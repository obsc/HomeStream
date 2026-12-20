'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// A profile partitions progress only. It never changes the authenticated account.
class Profiles {
  constructor(dir) {
    this.file = path.join(dir, 'profiles.json');
    this.groups = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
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
  change(ctx, body, remote) {
    const list = this.list(ctx).slice();
    const i = list.findIndex(p => p.id === body.id);
    if (body.action === 'remove' && i > 0) {
      list.splice(i, 1);
      this.save(this.scope(ctx), list);
      remote.clearProgress('profile:' + body.id);
      return { id: '' };
    }
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 24 || /[\x00-\x1f]/.test(name)) return { error: 'Enter a name up to 24 characters.' };
    const add = body.action === 'add';
    if (!add && (body.action !== 'rename' || i < 0)) return { error: 'Unknown profile.' };
    if (add && list.length >= 8) return { error: 'Eight profiles maximum.' };
    if (list.some((p, j) => (add || j !== i) && p.name.toLowerCase() === name.toLowerCase())) return { error: 'Name already in use.' };
    const id = add ? randomUUID() : body.id;
    list[add ? list.length : i] = { id, name };
    this.save(this.scope(ctx), list);
    return { id };
  }
}
module.exports = { Profiles };
