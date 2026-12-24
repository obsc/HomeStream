'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { Clips, isLocal } = require('../lib/clips');
test('LAN address only grants clip management on the server PC', () => {
  const request = { socket: { localAddress: '192.0.2.10', remoteAddress: '::ffff:192.0.2.10' },
    headers: { host: '192.0.2.10:8420', 'x-forwarded-for': '192.0.2.10' } };
  assert.equal(isLocal(request), true);
  request.headers.host = 'outside.example';
  assert.equal(isLocal(request), false);
  request.headers.host = '192.0.2.10:8420';
  request.socket.remoteAddress = '192.0.2.11';
  assert.equal(isLocal(request), false);
});
const { Library } = require('../lib/library');
const { Remote } = require('../lib/remote');
const { streamRange } = require('../lib/range');

test('host edits, library separation and single-video links', async t => {
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hs-clips-'));
  const media = path.join(dataDir, 'Media');
  const clipsDir = path.join(media, 'Game Clips');
  const cfg = { clipsDir, dataDir, mediaDirs: [media], ffmpegPath: 'ffmpeg', allowSoftwareTranscode: true };
  fs.mkdirSync(path.join(clipsDir, 'nested'), { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let file = path.join(clipsDir, 'nested', 'game.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=0.4', '-c:v', 'libvpx', file]);
  fs.writeFileSync(path.join(media, 'film.mp4'), 'public');
  fs.writeFileSync(path.join(clipsDir, 'notes.txt'), 'private');
  const library = new Library(cfg);
  const visible = [];
  await library.walk(media, visible);
  assert.deepEqual(visible.map(f => path.basename(f.path)), ['film.mp4']);

  const clips = new Clips(cfg);
  const helpers = {
    send(res, status, body, headers) {
      res.writeHead(status, headers);
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    },
    async readBody(req) { let s = ''; for await (const chunk of req) s += chunk; return JSON.parse(s); },
    streamRange,
  };
  const remote = new Remote(cfg, { handle: (req, res, ctx) => clips.shared(req, res, ctx.clip, helpers) });
  remote.settings.domain = 'example';
  let sharing = true;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/clips')) return clips.host(req, res, req.url, sharing ? remote.link() : null, helpers);
    req.headers.host = remote.fqdn();
    return remote.onRequest(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const get = (url, opts) => fetch(origin + url, opts);
  const list = async () => (await (await get('/clips/list')).json()).clips;
  const items = await list();
  assert.equal(items.length, 1);
  let id = items[0].id;
  const post = (action, body = {}, from = origin) => get('/clips/' + id + '/' + action, {
    method: 'POST', headers: { origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  const share = async () => new URL((await (await post('share', { hours: 1 })).json()).url).pathname;
  assert.equal((await post('edit', {}, 'https://example.org')).status, 403);
  assert.equal((await post('edit', { title: 'Win', description: 'Private' })).status, 200);
  assert.equal((await list())[0].title, 'Win');
  assert.equal((await post('share', { hours: -1 })).status, 400);
  assert.equal((await post('share', { hours: 1 })).status, 409);
  const old = new Date(Date.now() - 60000);
  assert.equal((await post('convert')).status, 409);
  const now = Date.now;
  let ahead = 31000;
  t.mock.method(Date, 'now', () => now() + ahead);
  assert.equal((await post('convert')).status, 200);
  assert.equal(fs.existsSync(file), false);
  file = file.replace('.webm', '.mp4');
  const ready = (await list())[0];
  assert.equal(ready.title, 'Win');
  assert.equal(ready.compatible, true);
  id = ready.id;
  await clips.prepare();
  assert.equal((await list())[0].id, id);
  const url = await share();
  const response = await get(url, { headers: { Range: 'bytes=1-9' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(file).subarray(1, 10));
  assert.equal((await get(url, { method: 'HEAD' })).status, 200);
  assert.equal((await get(url, { headers: { Range: 'bytes=9999999-' } })).status, 416);
  assert.equal((await get('/api/library')).status, 401);
  assert.equal((await get(url + '/more', { redirect: 'manual' })).status, 303);
  const second = await share();
  assert.notEqual(second, url);
  assert.equal((await get(url)).status, 404);
  clips.links.get(id).expires = Date.now() - 1;
  assert.equal((await get(second)).status, 404);
  assert.equal((await post('convert')).status, 200);
  const third = await share();
  assert.equal((await get(third)).headers.get('content-type'), 'video/mp4');
  sharing = false; // the page says a link comes back with sharing, and can be revoked meanwhile
  const paused = (await list())[0];
  assert.ok(paused.expires > Date.now() && !paused.url);
  sharing = true;
  assert.equal(new URL((await list())[0].url).pathname, third);
  sharing = false;
  await post('revoke');
  sharing = true;
  assert.equal((await get(third)).status, 404);
  const fourth = await share();
  fs.appendFileSync(file, 'replacement');
  assert.equal((await get(fourth)).status, 404);
  clips.revoke(id);
  fs.truncateSync(file, 32 * 1024 * 1024);
  const large = (await list())[0];
  clips.saveMetadata({ [large.id]: { ready: true } });
  const route = '/clips/' + large.id;
  const request = { method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: '{"hours":1}' };
  const active = await (await get(route + '/share', request)).json();
  const playing = await get(new URL(active.url).pathname);
  assert.equal(playing.status, 200);
  await get(route + '/revoke', request);
  await assert.rejects(playing.arrayBuffer());
  const source = path.join(clipsDir, 'source.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:d=3', '-f', 'lavfi', '-i', 'sine=duration=3', '-c:v', 'libx264', '-c:a', 'aac', source]);
  id = (await list()).find(c => c.name === 'source.mp4').id;
  clips.saveMetadata({ ...clips.metadata(), [id]: { ready: true, description: 'private' } });
  const original = fs.readFileSync(source);
  const originalLink = await share();
  const cut = { start: 0.71, end: 1.93, title: 'Highlight', mute: false };
  assert.equal((await post('trim', { ...cut, start: -1 })).status, 400);
  assert.equal((await post('trim', { ...cut, end: 15 })).status, 400);
  for (const mute of [false, true]) {
    const response = await post('trim', { ...cut, mute });
    assert.equal(response.status, 201);
    const result = await response.json();
    const saved = (await list()).find(c => c.id === result.id);
    assert.ok(saved.compatible && !saved.url && !saved.description);
    const target = path.join(clipsDir, saved.name);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', target]));
    assert.equal(probe.streams.length, mute ? 1 : 2);
    assert.ok(Math.abs(probe.format.duration - 1.22) < .1);
    const srcId = id;
    id = saved.id;
    const highlightLink = await share();
    assert.deepEqual(Buffer.from(await (await get(highlightLink)).arrayBuffer()), fs.readFileSync(target));
    id = srcId;
    assert.deepEqual(Buffer.from(await (await get(originalLink)).arrayBuffer()), original);
  }
  const incoming = path.join(clipsDir, 'new.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=2240x960:d=0.4', '-c:v', 'libx264', incoming]);
  fs.utimesSync(incoming, old, old);
  ahead = 0;
  await clips.prepare();
  assert.equal((await list()).find(c => c.name === 'new.mp4').compatible, false);
  ahead = 31000;
  await clips.prepare();
  const optimized = (await list()).find(c => c.name === 'new.mp4');
  assert.equal(optimized.compatible, true);
  const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', incoming]));
  assert.equal(streams[0].width, 1920);
  assert.ok(Math.abs(streams[0].height - 823) <= 1);
  await clips.host({ socket: { remoteAddress: '192.0.2.12' }, headers: { host: 'localhost' } },
    {}, '/clips/list', null, { send: (_, status) => assert.equal(status, 404) });
});
