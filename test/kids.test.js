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
  assert.equal(kidsCategory({ type: 'show' }, [{ root: 'Media', path: "Media/Kid's Shows/Example/S01E01.mp4" }]), null);
});

test('Marvel uses studio and timeline matches independently of folder names', () => {
  const { isMcu } = require('../lib/mcu');
  assert.equal(isMcu({ type: 'movie', title: 'Thor', year: 2011 }), true);
  assert.equal(isMcu({ type: 'movie', title: 'Thor', year: 1980 }, [{ path: 'Marvel/Thor.mp4' }]), false);
  assert.equal(isMcu({ type: 'show', meta: { title: "Marvel's The Punisher", studios: ['Marvel Television'] } }), true);
  assert.equal(isMcu({ type: 'movie', meta: { studios: ['Marvel Studios'] } }), true);
});
