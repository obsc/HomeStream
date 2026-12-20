'use strict';
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const pages = {
  '/control': ['index.html', 'text/html'],
  '/control/app.js': ['app.js', 'text/javascript'],
  '/control/style.css': ['style.css', 'text/css'],
};
function cpu() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    for (const value of Object.values(c.times)) total += value;
  }
  return { idle, total };
}
let gpu = null, lastGpu = 0;
function gpuLoad(encoder) {
  if (encoder.includes('nvenc') && Date.now() - lastGpu > 4500) {
    lastGpu = Date.now();
    execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 2500 }, (err, out) => { gpu = err ? null : parseInt(out, 10); });
  }
  return gpu;
}

// The local translation worker runs independently of server restarts. Only
// expose counts and basenames, never raw logs, subtitle text or prompts.
function translationBatch(results, outcomes, finished) {
  const queue = new Set();
  for (const { key, status } of results) {
    if (/^[a-f0-9]+-(zh|ko)$/.test(key) && (['poor', 'none'].includes(status) ||
        (finished && ['later', 'error'].includes(status)))) queue.add(key);
  }
  const done = new Map(outcomes.map(r => [r.key, r.status]));
  const pending = [...queue].filter(key => !done.has(key));
  const processed = [...queue].filter(key => done.has(key)).map(key => done.get(key));
  return { total: queue.size, done: processed.length, next: pending.slice(0, 3),
    translated: processed.filter(s => s === 'translated').length,
    review: processed.filter(s => !['translated', 'already covered', 'excluded', 'changed'].includes(s)).length };
}
async function readRows(file) {
  const rows = [];
  for (const line of (await fs.promises.readFile(file, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* last line may still be writing */ }
  }
  return rows;
}

class Control {
  constructor() {
    this.viewers = new Map();
    this.last = cpu();
    this.sampleTime = Date.now();
    this.bytes = 0;
    this.history = [];
    this.rates = new Map();
  }
  sample(jobs, encoder, now = Date.now()) {
    if (now - this.sampleTime < 1000) return;
    const next = cpu();
    const elapsed = next.total - this.last.total;
    this.load = elapsed > 0 ? Math.round(100 * (1 - (next.idle - this.last.idle) / elapsed)) : null;
    this.mbps = this.bytes * .008 / (now - this.sampleTime);
    this.bytes = 0;
    this.sampleTime = now;
    this.last = next;
    if (now - (this.history.at(-1)?.time || 0) < 9500) return;
    this.history.push({ time: now, cpu: this.load, gpu: gpuLoad(encoder || ''),
      mbps: +this.mbps.toFixed(2), ram: os.totalmem() - os.freemem(), free: jobs.freeBytes() });
    while (this.history.length > 360 || this.history[0].time < now - 3600000) this.history.shift();
  }
  estimate(key, done, total, now = Date.now()) {
    let r = this.rates.get(key);
    if (!total || done >= total) { this.rates.delete(key); return null; }
    if (!r || r.total !== total || done < r.done || now - r.changed > 300000) {
      this.rates.set(key, { total, start: done, done, since: now, changed: now });
      return null;
    }
    if (done > r.done) { r.done = done; r.changed = now; }
    if (done === r.start || now - r.since < 15000) return null;
    return Math.round((total - done) * (r.changed - r.since) / (done - r.start));
  }
  track(res, key, user, title, mode, sid) {
    const now = Date.now();
    for (const [id, v] of this.viewers) if (!v.open.size && now - v.last > 60000) this.viewers.delete(id);
    let v = this.viewers.get(key);
    if (!v) {
      v = { id: randomUUID(), open: new Set(), sid };
      this.viewers.set(key, v);
    }
    Object.assign(v, { user, title, mode, last: now });
    v.open.add(res);
    res.once('close', () => { v.open.delete(res); v.last = Date.now(); });
  }
  drop(sid) {
    for (const [key, v] of this.viewers) {
      if (!sid || sid !== v.sid) continue;
      for (const res of v.open) res.destroy();
      this.viewers.delete(key);
    }
  }
  async translations({ cfg, lib }) {
    const file = name => path.join(cfg.dataDir, name);
    const stat = name => fs.promises.stat(file(name)).then(s => s.mtimeMs).catch(() => 0);
    const [search, translated, finished, activity] = await Promise.all(
      ['recover-results.jsonl', 'recover-translations.jsonl', 'recover-finished.txt', 'llama-server.log'].map(stat));
    if (!search || !translated) return null;
    const stamp = [search, translated, finished].join('/');
    if (stamp !== this.batchStamp) {
      const [results, outcomes] = await Promise.all([
        readRows(file('recover-results.jsonl')), readRows(file('recover-translations.jsonl'))
      ]);
      this.batch = translationBatch(results, outcomes, !!finished);
      this.batchStamp = stamp;
    }
    const batch = this.batch;
    const next = batch.next.map(key => {
      const [id, lang] = key.split('-');
      return (lang === 'ko' ? 'Korean' : 'Chinese') + ' · ' + path.basename(lib.file(id)?.path || 'Unavailable title');
    });
    return { ...batch, next, last: translated, recent: Date.now() - activity < 60000 };
  }
  snapshot({ jobs, clips, remote, lib, cfg, party, timing, subfetch }) {
    const now = Date.now();
    const info = jobs.overview({ brief: true });
    this.sample(jobs, info.encoder, now);
    const active = new Set(['timing', 'translation']);
    for (const task of info.running) {
      const key = task.kind + '/' + task.file;
      active.add(key);
      task.eta = this.estimate(key, task.progress, 100, now);
    }
    for (const key of this.rates.keys()) if (!active.has(key)) this.rates.delete(key);
    const meta = clips.metadata();
    const cert = remote.certInfo();
    const files = Object.values(lib.db.files);
    return {
      history: this.history,
      timing: { ...timing.progress, current: timing.now, eta: this.estimate('timing', timing.progress.done, timing.progress.total, now) },
      upcoming: jobs.queue.slice(0, 3).concat((jobs.replacer?.queue || []).slice(0, 3)).slice(0, 3)
        .map(id => path.basename(lib.file(id)?.path || 'Unavailable title')),
      searching: subfetch?.current && path.basename(lib.file(subfetch.current)?.path || 'Unknown title'),
      clipsQueued: [...clips.files.values()].filter(c => c.id !== clips.converting && !meta[c.id]?.ready && !clips.failed.has(c.id)).map(c => c.name),
      uptime: process.uptime(), cpu: this.load, gpu: gpuLoad(info.encoder), mbps: this.mbps,
      ram: os.totalmem() - os.freemem(), totalRam: os.totalmem(),
      media: files.reduce((n, f) => n + (f.size || 0), 0), files: files.length,
      free: jobs.freeBytes(), limit: cfg.cacheLimitGB, reserve: cfg.minFreeGB,
      cache: [...jobs.prepMeta.values()].reduce((n, m) => n + (m.bytes || 0), 0),
      recordings: [...clips.files.values()].reduce((n, c) => n + c.size, 0),
      converting: clips.files.get(clips.converting)?.name, failedClips: clips.failed.size,
      shares: [...clips.links].map(([id, l]) => ({ id, name: meta[id]?.title || l.clip.name, expires: l.expires, streams: l.responses.size })),
      viewers: [...this.viewers.values()].filter(v => v.open.size || now - v.last < 60000)
        .map(v => ({ id: v.id, user: v.user, title: v.title, mode: v.mode, signedIn: !!remote.sessions[v.sid] })),
      party: !!party.party, jobs: info, paused: !!jobs.manualPause,
      failed: Object.keys(jobs.state).filter(id => jobs.state[id] === 'failed').map(id => path.basename(lib.file(id)?.path || id)),
      phase: remote.brief().phase, certificate: cert?.to, error: remote.state.error,
      activity: remote.activity.filter(e => ['signin', 'failed', 'alert', 'account'].includes(e.kind)).slice(-8).reverse()
    };
  }
  async handle(req, res, route, services, { send, readBody }) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && Object.hasOwn(pages, route)) {
      const [file, type] = pages[route];
      return send(res, 200, await fs.promises.readFile(path.join(__dirname, 'control-ui', file)), { 'Content-Type': type + '; charset=utf-8' });
    }
    if (route !== '/control/status') return send(res, 404, 'Not found');
    if (req.method === 'GET') {
      const translation = await this.translations(services).catch(() => null);
      if (translation) translation.eta = this.estimate('translation', translation.done, translation.total);
      return send(res, 200, { ...this.snapshot(services), translation });
    }
    if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host ||
        !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 403, 'Not allowed');
    const { action, id } = await readBody(req).catch(() => null) || {};
    const { remote, jobs, clips } = services;
    if (action === 'pause' || action === 'resume') {
      jobs.manualPause = action === 'pause';
      if (jobs.manualPause) jobs.yieldForPlayback();
      else jobs.pump();
    } else if (action === 'revoke' && clips.links.has(id)) clips.revoke(id);
    else if (action === 'signout') {
      const v = [...this.viewers.values()].find(x => x.id === id);
      if (!v?.sid || !remote.sessions[v.sid]) return send(res, 409, { error: 'Session ended.' });
      remote.dropSessions((s, sid) => sid === v.sid);
    } else if (action === 'cache') jobs.enforceLimit(0, true);
    else return send(res, 400, { error: 'Action unavailable.' });
    return send(res, 200, { ok: true });
  }
}
module.exports = { Control, translationBatch };
