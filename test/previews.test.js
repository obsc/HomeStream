'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { previews } = require('../lib/previews');
test('seek previews validate time, share work and reuse nearby frames', async () => {
  const f = { id: 'abc', path: 'movie.mp4', probe: { video: {}, duration: 65 } };
  let calls = 0;
  const preview = previews('ffmpeg', (bin, args, opts, done) => {
    calls++;
    assert.equal(args[args.indexOf('-ss') + 1], '10');
    setImmediate(() => done(null, Buffer.from('frame')));
  });
  for (const t of [-1, '', 65, 'x']) assert.equal(await preview(f, t), undefined);
  const frames = await Promise.all([preview(f, 11), preview(f, 12), preview(f, 31)]);
  assert.equal(frames[0], frames[1]);
  assert.equal(frames[2], undefined);
  assert.equal(await preview(f, 14), frames[0]);
  assert.equal(calls, 1);
});
