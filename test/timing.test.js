'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../tools/subs-speech');
const { Timing } = require('../lib/timing');
const path = require('node:path');
const fs = require('node:fs');

test('an old timing stamp rechecks both sources once, then resumes from disk', async t => {
  const dataDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hs-timing-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const f = { id: 'sample', path: path.join(dataDir, 'film.mp4'), itemKey: 'film', probe: { audio: [{}] } };
  const lib = { db: { files: { sample: f } }, file: () => f };
  const jobs = { subsPending: () => false, streamingRecently: () => false, backgroundBusy: () => false, subtitlesWaiting: () => false };
  const worker = new Timing({ dataDir }, lib, jobs);
  fs.mkdirSync(path.join(dataDir, 'subs', f.id), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'subs', f.id, '2.vtt'), 'WEBVTT');
  fs.writeFileSync(path.join(dataDir, 'film.ko.srt'), 'sample');
  worker.state.videos.sample = (await worker.signature(f)).sig;
  worker.gaming = worker.driveBusy = async () => false;
  const calls = [];
  worker.tool = async (name, args) => { calls.push([name, args]); return []; };
  const hold = setTimeout(() => {}, 5000);
  try { await worker.round(); } finally { clearTimeout(hold); }
  assert.equal(calls.length, 2);
  for (const [, args] of calls) assert.deepEqual(args.slice(0, 4), ['--fix', '--video-id', 'sample', '--recheck']);
  const next = new Timing({ dataDir }, lib, jobs);
  assert.equal((await next.list()).length, 0);
  assert.equal(next.progress.done, 1);
  fs.writeFileSync(path.join(dataDir, 'film.zh.srt'), 'sample');
  assert.equal((await next.list()).length, 1);
});
const z = require('../tools/subs-zh');
const loud = new Float32Array(12000), cues = [];
let seed = 24;
const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647;
for (let i = 200; i < 11700; i += 40 + Math.floor(rand() * 80)) {
  const end = i + 15 + Math.floor(rand() * 25);
  loud.fill(40, i, end);
  cues.push({ start: i * 50, end: end * 50, text: '안녕하세요\n你好' });
}
const shift = (c, d) => ({ ...c, start: c.start + d, end: c.end + d });
test('recovers early and late subtitle tracks and leaves synced cues intact', () => {
  for (const ms of [0, 1250, -2500, 6000, -6500]) {
    const result = S.fit(cues.map(c => shift(c, ms)), loud);
    assert.equal(result.moved, Math.abs(ms));
    assert.equal(result.height, S.check(result.cues, loud).now);
    assert.deepEqual(z.parseAny(z.toSrt(result.cues)).cues, cues);
  }
});
test('a change of offset after a cut improves actual playback timing', () => {
  const off = cues.map(c => shift(c, c.start > 300000 ? -1000 : 1250));
  const result = S.fit(off, loud);
  assert.ok(result.height > 0.9);
  assert.ok(S.safeTiming(off, result.cues));
});
test('split and merged translations keep their internal boundaries and text', () => {
  const split = cues.flatMap(c => {
    const mid = Math.round((c.start + c.end) / 2);
    return [{ ...c, start: c.start + 50, end: mid }, { ...c, start: mid, end: c.end - 50 }];
  });
  for (const [a, b] of [[split, cues], [cues, split]]) {
    const result = S.alignToRef(a, b, loud);
    assert.deepEqual(result.cues, a);
  }
});
test('a partner track cannot drag good subtitles away from speech', () => {
  for (const offset of [50, -100, 300, 500]) {
    const ref = cues.map(c => shift(c, offset));
    const result = S.alignToRef(cues, ref, loud);
    assert.ok(S.score(result.cues, loud) >= S.score(cues, loud));
    assert.deepEqual(S.alignToRef(cues, ref, null).cues, cues);
  }
  const silent = S.fit(cues, new Float32Array(loud.length));
  assert.equal(silent.moved, 0);
  assert.equal(silent.bad, false);
});
