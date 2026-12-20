'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const options = {
  avatar: ['fox', 'bear', 'cat', 'panda', 'bunny', 'frog',
    'dog', 'tiger', 'koala', 'pig', 'raccoon', 'owl', 'penguin', 'lion', 'chick', 'duck', 'hamster', 'mouse',
    'sheep', 'cow', 'seal', 'otter', 'monkey', 'deer', 'red-panda', 'elephant', 'octopus', 'whale', 'hedgehog', 'axolotl'],
  accent: ['coral', 'mint', 'sky', 'gold', 'rose'],
  audio: ['', 'en', 'zh', 'ko', 'ja', 'es', 'fr', 'de'],
  subtitles: ['', 'off', 'en', 'zh', 'ko', 'ja', 'es', 'fr', 'de'],
};

// A profile partitions viewer preferences, lists and progress. It never changes the authenticated account.
class Profiles {
  get avatars() { return options.avatar; }
  constructor(dir) {
    this.file = path.join(dir, 'profiles.json');
    try {
      this.groups = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
    } catch (e) {
      console.error(`[profiles] could not read ${this.file}: ${e.message}`);
      this.groups = {};
    }
  }
  scope(ctx) {
    return ctx.remote && ctx.role !== 'owner' ? 'user:' + ctx.user : 'home';
  }
  list(ctx) {
    return this.groups[this.scope(ctx)] || [{ id: '', name: this.scope(ctx) === 'home' ? 'Home' : ctx.user }];
  }
  resolve(ctx, id) {
    if (!id) return ctx;
    if (!this.list(ctx).some(p => p.id === id)) return null;
    return { ...ctx, profile: id };
  }
  save(scope, list) {
    const groups = { ...this.groups, [scope]: list };
    if (!list) delete groups[scope];
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(groups), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    this.groups = groups;
  }
  change(ctx, body, remote, library) {
    const list = this.list(ctx).slice();
    const i = list.findIndex(p => p.id === body.id);
    if (body.action === 'remove' && i > 0) {
      list.splice(i, 1);
      this.save(this.scope(ctx), list);
      remote.clearProgress('profile:' + body.id);
      return { id: '' };
    }
    if (body.action === 'saveTitle' && i >= 0) {
      const { key, saved } = body;
      if (typeof key !== 'string' || typeof saved !== 'boolean' || !Object.hasOwn(library.db.items, key))
        return { error: 'Title unavailable.' };
      const titles = (list[i].titles || []).filter(k => k !== key && Object.hasOwn(library.db.items, k));
      if (saved) titles.unshift(key);
      list[i] = { ...list[i], titles };
      this.save(this.scope(ctx), list);
      return { titles };
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 24 || /[\x00-\x1f]/.test(name)) return { error: 'Enter a name up to 24 characters.' };
    const add = body.action === 'add';
    if (!add && (body.action !== 'rename' || i < 0)) return { error: 'Unknown profile.' };
    if (add && list.length >= 8) return { error: 'Eight profiles maximum.' };
    if (list.some((p, j) => (add || j !== i) && p.name.toLowerCase() === name.toLowerCase())) return { error: 'Name already in use.' };
    const id = add ? randomUUID() : body.id;
    const person = add ? { avatar: options.avatar[list.length % options.avatar.length] } : { ...list[i] };
    for (const [field, choices] of Object.entries(options)) {
      if (!Object.hasOwn(body, field)) continue;
      if (!choices.includes(body[field])) return { error: 'Invalid profile setting.' };
      person[field] = body[field];
    }
    list[add ? list.length : i] = { ...person, id, name };
    this.save(this.scope(ctx), list);
    return { id };
  }
}
module.exports = { Profiles };
