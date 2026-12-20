'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { kidsCategory } = require('../lib/parse');

test('kids shelves use ratings and Family, never animation alone', () => {
  const shelf = (type, certification, genres) => kidsCategory({ type, meta: { certification, genres } }, []);
  assert.equal(shelf('movie', 'G'), 'kids-movie');
  assert.equal(shelf('movie', 'PG', ['Family']), 'kids-movie');
  assert.equal(shelf('movie', 'PG-13', ['Family']), null);
  assert.equal(shelf('movie', 'PG', ['Animation']), null);
  assert.equal(shelf('show', 'TV-Y7'), 'kids-show');
  assert.equal(shelf('show', 'TV-PG', ['Family']), 'kids-show');
  assert.equal(shelf('show', 'TV-MA', ['Animation']), null);
  assert.equal(kidsCategory({ type: 'show' }, [{ root: 'Media', path: "Media/Kid's Shows/Example/S01E01.mp4" }]), 'kids-show');
});
