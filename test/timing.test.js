'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('../tools/subs-speech');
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
