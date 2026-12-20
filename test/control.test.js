'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Control } = require('../lib/control');

test('history is bounded and ETAs require progress, reset and expire', () => {
  const c = new Control();
  const start = Date.now();
  for (let i = 1; i <= 370; i++) c.sample({ freeBytes: () => 100 }, '', start + i * 10000);
  assert.equal(c.history.length, 360);
  assert.equal(c.estimate('batch', 30, 100, 0), null);
  assert.equal(c.estimate('batch', 40, 100, 20000), 120000);
  assert.equal(c.estimate('batch', 40, 100, 330000), null);
  assert.equal(c.estimate('batch', 10, 100, 340000), null);
  assert.equal(c.estimate('batch', 100, 100, 350000), null);
});
