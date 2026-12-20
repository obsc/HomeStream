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

class Control {
  constructor() {
    this.viewers = new Map();
    this.last = cpu();
    this.sampleTime = Date.now();
    this.bytes = 0;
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
  snapshot({ jobs, clips, remote, lib, cfg, party }) {
    const now = Date.now();
    if (now - this.sampleTime >= 1000) {
      const next = cpu();
      this.load = Math.round(100 * (1 - (next.idle - this.last.idle) / (next.total - this.last.total)));
      this.mbps = this.bytes * .008 / (now - this.sampleTime);
      this.bytes = 0;
      this.sampleTime = now;
      this.last = next;
    }
    const info = jobs.overview({ brief: true });
    const meta = clips.metadata();
    const cert = remote.certInfo();
    const files = Object.values(lib.db.files);
    return {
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
    if (req.method === 'GET') return send(res, 200, this.snapshot(services));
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
module.exports = { Control };
