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
