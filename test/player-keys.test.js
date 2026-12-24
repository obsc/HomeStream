'use strict';
const test = require('node:test');
const assert = require('node:assert');

global.window = {};
require('../public/subs-core.js');
const { frameTime, readChoices, saveChoice, stepVolume, subsToRestore } = global.window.HSSubs;

test('volume keys move in 5% steps, stay within range, and only up unmutes', () => {
  const video = { volume: 0.98, muted: false };
  assert.equal(stepVolume(video, 1), 'Volume 100%');
  assert.equal(stepVolume(video, 1), 'Volume 100%');
  assert.equal(stepVolume(video, -1), 'Volume 95%');
  video.muted = true;
  assert.equal(stepVolume(video, -1), 'Volume 90% (muted)');
  assert.equal(stepVolume(video, 1), 'Volume 95%');
  video.volume = 0.02;
  assert.equal(stepVolume(video, -1), 'Volume 0%');
});

test('the subtitle key brings back what was on before', () => {
  const list = [{ t: 'en', base: 'en' }, { t: 'signs', base: 'ja', forced: true }, { t: 'ja', base: 'ja' }];
  const data = {};
  const store = { get: (k) => data[k], set: (k, v) => { data[k] = v; } };
  const choice = () => readChoices(store)['show:x'];

  saveChoice(store, 'show:x', { base: 'ja', forced: true });
  saveChoice(store, 'show:x', 'off');
  assert.equal(choice().pick, 'off');
  assert.deepEqual(subsToRestore(list, choice()), { track: 'signs' });

  saveChoice(store, 'show:x', { base: 'en+ja' });
  saveChoice(store, 'show:x', 'off');
  assert.deepEqual(subsToRestore(list, choice()), { bases: ['en', 'ja'] });
  assert.deepEqual(subsToRestore([list[2]], choice()), { track: 'ja' }); // the next episode lacks English
});

test('with nothing on before, the subtitle key uses the profile, then English, then the first track', () => {
  const list = [{ t: 'fr', base: 'fr' }, { t: 'en', base: 'en' }];
  assert.deepEqual(subsToRestore(list, undefined, { base: 'fr' }), { track: 'fr' });
  assert.deepEqual(subsToRestore(list, { pick: 'off' }), { track: 'en' });
  assert.deepEqual(subsToRestore([list[0]]), { track: 'fr' });
  assert.deepEqual(subsToRestore([]), { track: null });
});

test('frame keys move exactly one picture, also far into a 23.976 fps film', () => {
  const rate = 24000 / 1001;
  const frame = (t) => Math.floor(t * rate);
  let t = 7000 / rate; // right on the edge of picture 7000
  for (let i = 1; i <= 500; i++) { t = frameTime(t, 1, 23.98, 7200); assert.equal(frame(t), 7000 + i); }
  for (let i = 1; i <= 500; i++) { t = frameTime(t, -1, 23.98, 7200); assert.equal(frame(t), 7500 - i); }
  assert.equal(frame(frameTime(7000, 1, 23.98, 7200)), frame(7000) + 1);
});

test('frame keys stop at the first and before the last picture, and assume 24 fps when the rate is unknown', () => {
  assert.equal(frameTime(0, -1, 25, 10), 0.02);
  assert.equal(frameTime(9.9, 1, 25, 10), 9.94);
  assert.equal(frameTime(9.94, 1, 25, 10), 9.94);
  assert.equal(frameTime(10, -1, 25, 10), 9.94);
  assert.equal(frameTime(1, 1, null, NaN), 25.5 / 24);
});
