'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Profiles } = require('../lib/profiles');
const { Remote } = require('../lib/remote');
const { Control } = require('../lib/control');

test('profiles persist and stay within the authorized account', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-profiles-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const profiles = new Profiles(dataDir);
  const remote = new Remote({ dataDir }, { profiles, lib: { file: id => ({ id, itemKey: 'movie' }) } });
  remote.saveProgress = () => {};
  const home = { remote: false }, owner = { remote: true, role: 'owner' };
  const guest = { remote: true, user: 'friend', role: 'guest' };
  const { id } = profiles.change(home, { action: 'add', name: 'Second' }, remote);
  assert.equal(new Profiles(dataDir).resolve(owner, id).profile, id);
  assert.equal(profiles.resolve(guest, id), null);
  assert.ok(profiles.change(guest, { action: 'remove', id }, remote).error);
  assert.ok(profiles.change(home, { action: 'remove', id: '' }, remote).error);
  assert.ok(profiles.change(home, { action: 'add', name: 'second' }, remote).error);
  profiles.change(owner, { action: 'rename', id, name: 'Test' }, remote);
  assert.equal(profiles.list(home)[1].name, 'Test');
  remote.setProgress('profile:' + id, 'video', 240, 900);
  assert.equal(remote.progressOf('friend', 'video'), null);
  assert.equal(remote.progressOf('profile:' + id, 'video').position, 240);
  profiles.change(home, { action: 'remove', id }, remote);
  assert.equal(remote.progressOf('profile:' + id, 'video'), null);
  assert.equal(profiles.resolve(home, id), null);
});
test('control actions reject foreign origins and only sign out the selected device', async () => {
  const control = new Control();
  const remote = { sessions: { a: {}, b: {} }, dropSessions: Remote.prototype.dropSessions,
    streams: new Map(), lives: new Map(), saveSessions() {} };
  control.viewers.set('test', { sid: 'a', id: 'test' });
  const req = { method: 'POST', headers: { host: 'localhost', origin: 'https://example.org', 'content-type': 'application/json' } };
  const call = () => control.handle(req, { setHeader() {} }, '/control/status', { remote }, {
    send: (_, status) => status, readBody: async () => ({ action: 'signout', id: 'test' })
  });
  assert.equal(await call(), 403);
  assert.ok(remote.sessions.a);
  req.headers.origin = 'http://localhost';
  assert.equal(await call(), 200);
  assert.deepEqual(Object.keys(remote.sessions), ['b']);
});
