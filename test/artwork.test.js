'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tmdb = require('../lib/tmdb');
const { Library } = require('../lib/library');

test('missing season posters and episode stills are downloaded again, with failures retried later', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-art-'));
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = { dataDir: dir, imagesDir: path.join(dir, 'images') };
  tmdb.init(cfg);
  fs.mkdirSync(cfg.imagesDir);
  fs.writeFileSync(path.join(cfg.imagesDir, 'still-w300-have.jpg'), 'old');
  const video = path.join(dir, 'a.mkv');
  fs.writeFileSync(video, '');
  const item = {
    title: 'Lantern', meta: { title: 'Lantern' },
    seasons: { 1: { poster: 'poster-w342-p.jpg', episodes: { 1: { still: 'still-w300-have.jpg' }, 2: { still: 'still-w300-gone.jpg' }, 3: { still: 'still-w300-dead.jpg' }, 4: { still: null } } } },
  };
  let asked = [];
  global.fetch = async (url) => { asked.push(String(url).split('/t/p')[1]); return new Response('pic', { status: /dead/.test(url) ? 404 : 200 }); };
  const run = (self, files = [{ path: video }]) => Library.prototype.restoreSeasonPictures.call(self, item, files);

  const lib = { cfg };
  assert.equal(await run(lib, [{ path: path.join(dir, 'unplugged.mkv') }]), false);
  assert.deepEqual(asked, []);

  assert.equal(await run(lib), true);
  assert.deepEqual(asked, ['/w342/p.jpg', '/w300/gone.jpg', '/w300/dead.jpg']);
  assert.equal(fs.readFileSync(path.join(cfg.imagesDir, 'still-w300-gone.jpg'), 'utf8'), 'pic');
  assert.equal(fs.readFileSync(path.join(cfg.imagesDir, 'still-w300-have.jpg'), 'utf8'), 'old');

  asked = [];
  assert.equal(await run(lib), false);
  assert.deepEqual(asked, []); // the 404 is not asked for on every scan

  const offline = { cfg };
  global.fetch = async () => { asked.push('x'); throw new Error('offline'); };
  assert.equal(await run(offline), false);
  assert.equal(await run(offline), false);
  assert.equal(asked.length, 1);
});
