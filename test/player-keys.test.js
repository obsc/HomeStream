'use strict';
const test = require('node:test');
const assert = require('node:assert');

global.window = {};
require('../public/subs-core.js');
const { stepVolume } = global.window.HSSubs;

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
