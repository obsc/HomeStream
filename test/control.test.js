'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { translationBatch } = require('../lib/control');

test('translation totals follow the worker, counting each language once', () => {
  const results = ['ab-ko', 'ab-zh', 'ab-zh', 'cd-en', 'cd-ko'].map(key => ({ key, status: 'none' }));
  results.push({ key: 'ef-zh', status: 'later' }, { key: 'ba-zh', status: 'ok' });
  const out = [{ key: 'ab-ko', status: 'translated' }, { key: 'ab-zh', status: 'no verified English' }];
  assert.deepEqual(translationBatch(results, out, false),
    { total: 3, done: 2, translated: 1, review: 1, next: ['cd-ko'] });
  assert.deepEqual(translationBatch(results, out, true),
    { total: 4, done: 2, translated: 1, review: 1, next: ['cd-ko', 'ef-zh'] });
});

test('history is bounded and ETAs require progress, reset and expire', () => {
  const c = new (require('../lib/control').Control)();
  const start = Date.now();
  for (let i = 1; i <= 370; i++) c.sample({ freeBytes: () => 100 }, '', start + i * 10000);
  assert.equal(c.history.length, 360);
  assert.equal(c.estimate('batch', 30, 100, 0), null);
  assert.equal(c.estimate('batch', 40, 100, 20000), 120000);
  assert.equal(c.estimate('batch', 40, 100, 330000), null);
  assert.equal(c.estimate('batch', 10, 100, 340000), null);
  assert.equal(c.estimate('batch', 100, 100, 350000), null);
});
