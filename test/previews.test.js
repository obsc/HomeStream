'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { previews } = require('../lib/previews');

const f = { id: 'abc', path: 'movie.mp4', probe: { video: {}, duration: 650 } };
const secondOf = (args) => Number(args[args.indexOf('-ss') + 1]);

test('seek previews validate time, share work and reuse nearby frames', async () => {
  let calls = 0;
  const preview = previews('ffmpeg', (bin, args, opts, done) => {
    calls++;
    setImmediate(() => done(null, Buffer.from('frame' + secondOf(args))));
  });
  for (const t of [-1, '', 650, 'x']) assert.equal(await preview(f, t), undefined);
  const frames = await Promise.all([preview(f, 11), preview(f, 12), preview(f, 31)]);
  assert.equal(frames[0], frames[1]);
  assert.equal(String(frames[2]), 'frame30'); // asked for while another was being made
  assert.equal(await preview(f, 14), frames[0]);
  assert.equal(calls, 2);
});

test('a moving pointer gets the newest spot first, and only a few requests wait', async () => {
  const order = [], held = [];
  const preview = previews('ffmpeg', (bin, args, opts, done) => {
    order.push(secondOf(args));
    held.push(() => done(null, Buffer.from('frame' + secondOf(args))));
  });
  const all = [];
  for (let t = 0; t < 100; t += 10) all.push(preview(f, t));
  assert.deepEqual(order, [0, 10]); // two at a time
  while (held.length) { held.shift()(); await new Promise(setImmediate); }
  const frames = await Promise.all(all);
  assert.deepEqual(order, [0, 10, 90, 80, 70, 60]);
  assert.equal(String(frames[9]), 'frame90');
  assert.equal(frames[3], undefined);
  assert.equal(String(await Promise.all([preview(f, 30), held.shift()()]).then((r) => r[0])), 'frame30'); // let go earlier, fine now
});

test('a spot with no marked keyframe is read once more in full; a timeout is not', async () => {
  let calls = 0;
  const preview = previews('ffmpeg', (bin, args, opts, done) => {
    calls++;
    if (secondOf(args) === 50) return done(Object.assign(new Error('timeout'), { killed: true }));
    done(null, args.includes('-skip_frame') ? Buffer.alloc(0) : Buffer.from('full'));
  });
  assert.equal(String(await preview(f, 20)), 'full');
  assert.equal(calls, 2);
  assert.equal(await preview(f, 50), undefined);
  assert.equal(calls, 3);
});
