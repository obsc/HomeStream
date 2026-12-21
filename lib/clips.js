'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const parse = require('./parse');
const ff = require('./ffmpeg');

const pages = {
  '/clips': ['index.html', 'text/html; charset=utf-8'],
  '/clips/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/clips/style.css': ['style.css', 'text/css; charset=utf-8'],
};
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const fingerprint = st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
const missing = (res, send) => send(res, 404, 'Clip unavailable');
function isLocal(req) {
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const local = (req.socket.localAddress || '').replace(/^::ffff:/, '');
  const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  if (peer === '127.0.0.1' || peer === '::1') return ['localhost', '127.0.0.1', '[::1]'].includes(host);
  // A browser on the server can use its LAN IP. Never trust forwarded address headers.
  return !!local && peer === local && host === local;
}

class Clips {
  constructor(cfg) {
    this.cfg = cfg;
    this.root = cfg.clipsDir;
    this.meta = path.join(cfg.dataDir, 'clips.json');
    this.failed = new Map();
    this.files = new Map();
    this.links = new Map();
    this.tokens = new Map();
  }

  async scan() {
    const files = new Map();
    let realRoot;
    try { realRoot = await fsp.realpath(this.root); }
    catch (e) { if (e && e.code === 'ENOENT') { this.files = files; for (const id of this.links.keys()) this.revoke(id); return []; } throw e; }
    const noInnerSymlink = async (target) => {
      const expected = path.join(realRoot, path.relative(this.root, target));
      return !path.relative(expected, await fsp.realpath(target));
    };
    const visit = async dir => {
      if (!await noInnerSymlink(dir)) return;
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) await visit(file);
        if (!entry.isFile() || !parse.isVideo(file) || parse.isPartialOutput(file)) continue;
        const st = await fsp.lstat(file).catch(() => null);
        if (!st?.isFile() || st.nlink !== 1 || !st.size) continue;
        const name = path.relative(this.root, file);
        const stamp = fingerprint(st);
        const id = hash(name + '\0' + stamp);
        files.set(id, { id, file, name, stamp, size: st.size, time: st.mtimeMs, changed: st.ctimeMs });
      }
    };
    await visit(this.root);
    this.files = files;
    for (const id of this.links.keys()) if (!files.has(id)) this.revoke(id);
    return [...files.values()].sort((a, b) => b.time - a.time);
  }

  metadata() {
    try { return JSON.parse(fs.readFileSync(this.meta, 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  }

  revoke(id) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    this.tokens.delete(link.token);
    clearTimeout(link.timer);
    for (const response of link.responses) response.destroy();
  }

  async valid(clip) {
    if (!clip) return false;
    let realRoot;
    try { realRoot = await fsp.realpath(this.root); } catch { return false; }
    const expected = path.join(realRoot, path.relative(this.root, clip.file));
    if (path.relative(expected, await fsp.realpath(clip.file))) return false;
    const st = await fsp.lstat(clip.file);
    return st.isFile() && st.nlink === 1 && fingerprint(st) === clip.stamp;
  }

  saveMetadata(meta) {
    fs.writeFileSync(this.meta + '.tmp', JSON.stringify(meta), { mode: 0o600 });
    fs.renameSync(this.meta + '.tmp', this.meta);
  }

  start() {
    if (this.cfg.directOnly) return;
    const tick = async () => {
      try { await this.prepare(); }
      catch (e) { if (e.code !== 'ENOENT') console.warn('[clips]', e.message); }
      if (!this.stopped) setTimeout(tick, 15000).unref();
    };
    tick();
  }

  stop() {
    this.stopped = true;
    this.controller?.abort();
  }

  async prepare() {
    const files = await this.scan();
    const meta = this.metadata();
    for (const clip of files) {
      if (this.converting || this.stopped) return;
      if (meta[clip.id]?.ready || Date.now() - Math.max(clip.time, clip.changed) < 30000 ||
          Date.now() - (this.failed.get(clip.id) || 0) < 3600000) continue;
      try { await this.convert(clip); }
      catch (e) {
        this.failed.set(clip.id, Date.now());
        console.warn('[clips] Kept source:', e.message.trim().split('\n').at(-1));
      }
    }
  }

  async convert(clip, trim = null) {
    if (this.cfg.directOnly) throw new Error('Clip conversion is disabled in directOnly mode');
    if (this.converting) throw new Error('Clip conversion busy');
    this.converting = clip.id;
    this.controller = new AbortController();
    const opts = { signal: this.controller.signal };
    const ext = path.extname(clip.file);
    const same = !trim && ext.toLowerCase() === '.mp4';
    const out = trim ? path.join(this.root, 'Highlight-' + crypto.randomUUID() + '.mp4') : same ? clip.file : clip.file.slice(0, -ext.length) + '.mp4';
    const tmp = path.join(path.dirname(out), crypto.randomUUID() + '.partial.mp4');
    try {
      if (!await this.valid(clip) || (!same && fs.existsSync(out))) throw new Error('Source changed or destination exists');
      const disk = await fsp.statfs(this.root);
      const reserve = (Number(this.cfg.minFreeGB) || 0) * 1024 ** 3;
      if (disk.bavail * disk.bsize < reserve + clip.size) throw new Error('Low disk space');
      const probe = async file => ff.parseProbe(JSON.parse(await ff.run(this.cfg.ffprobePath || 'ffprobe',
        ['-v', 'error', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', file], opts)));
      const p = await probe(clip.file);
      if (!p.video || !p.duration || p.audio.length > 1 || p.subtitles.length) throw new Error('Unsupported tracks');
      if (trim && trim.end > p.duration + 0.05) throw new RangeError('End beyond duration');
      const duration = trim ? trim.end - trim.start : p.duration;
      const direct = !trim && p.video.codec === 'h264' && p.video.pixFmt === 'yuv420p' &&
        p.video.width <= 1920 && p.video.height <= 1080 && p.bitrate > 0 && p.bitrate <= 8000000;
      const plan = direct ? { mode: 'audio' } : {
        mode: 'video', maxWidth: 1920, maxHeight: 1080, maxBitrate: 9100000, targetBitrate: 7000000,
      };
      if (!direct && !ff.getEncoder() && !this.cfg.allowSoftwareTranscode) throw new Error('No encoder available');
      const codec = ff.codecArgs(p, plan, { hevcOk: false, eac3Ok: false, audioIdx: 0, live: false });
      // NVENC otherwise emits non-IDR I-frames that MP4 players cannot seek to independently.
      if (codec.includes('h264_nvenc')) codec.push('-forced-idr', '1');
      await ff.run(this.cfg.ffmpegPath, ['-nostdin', '-n', '-xerror', '-v', 'error', '-protocol_whitelist', 'file',
        ...(trim ? ['-ss', String(trim.start)] : []), '-i', clip.file,
        ...(trim ? ['-t', String(duration)] : []), ...codec, ...(trim?.mute ? ['-an'] : []), '-map_metadata', '-1', '-map_chapters', '-1',
        ...(direct ? [] : ['-force_key_frames', 'expr:gte(t,n_forced*2)']),
        '-movflags', '+faststart', tmp], opts);
      const result = await probe(tmp);
      if (result.video?.codec !== 'h264' || result.video.width > 1920 || result.video.height > 1080 ||
          !result.duration || Math.abs(duration - result.duration) > (trim ? 0.12 : 0.5) ||
          result.audio.length !== (trim?.mute ? 0 : p.audio.length) || result.audio.some(a => a.codec !== 'aac')) throw new Error('Output validation failed');
      await ff.run(this.cfg.ffmpegPath, ['-nostdin', '-v', 'error', '-xerror', '-i', tmp, '-f', 'null', '-'], opts);
      const date = new Date(trim ? Date.now() : clip.time);
      await fsp.utimes(tmp, date, date);
      if (!await this.valid(clip) || this.stopped) throw new Error('Source changed');
      const meta = this.metadata();
      if (same) fs.renameSync(tmp, out);
      else {
        try {
          fs.linkSync(tmp, out); // exclusive creation, never replace a neighboring MP4
          fs.unlinkSync(tmp);
        } catch (e) {
          if (['EPERM', 'ENOTSUP', 'EXDEV'].includes(e && e.code) && !fs.existsSync(out)) fs.renameSync(tmp, out);
          else throw e;
        }
      }
      const name = path.relative(this.root, out);
      const id = hash(name + '\0' + fingerprint(fs.statSync(out)));
      meta[id] = trim ? { title: trim.title, ready: true } : { ...meta[clip.id], ready: true };
      if (!trim && id !== clip.id) delete meta[clip.id];
      this.saveMetadata(meta);
      if (!trim && !same && fingerprint(fs.lstatSync(clip.file)) === clip.stamp) fs.unlinkSync(clip.file);
      this.failed.delete(clip.id);
      console.log('[clips] Streaming MP4 ready:', result.video.width, 'x', result.video.height, Math.round(result.bitrate / 1000), 'kbps');
      return { id, name };
    } finally {
      this.converting = null;
      this.controller = null;
      await fsp.unlink(tmp).catch(() => {});
    }
  }

  async host(req, res, route, base, { readBody, send, streamRange }) {
    if (!isLocal(req)) return missing(res, send);
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const get = ['GET', 'HEAD'].includes(req.method);
    try {
      if (get && Object.hasOwn(pages, route)) {
        const [file, type] = pages[route];
        return send(res, 200, await fsp.readFile(path.join(__dirname, 'clips-ui', file)), { 'Content-Type': type });
      }
      if (get && route === '/clips/list') {
        const files = await this.scan();
        const meta = this.metadata();
        return send(res, 200, { sharing: !!base, clips: files.map(({ id, name, size, time }) => {
          const link = this.links.get(id);
          return { id, name, size, time, ...meta[id], compatible: !!meta[id]?.ready, failed: this.failed.has(id),
            expires: link?.expires, url: link && base ? base + '/clip/' + link.token : undefined };
        }) });
      }
      const match = /^\/clips\/([a-f0-9]{64})\/(video|edit|share|revoke|convert|trim)$/.exec(route);
      if (!match) return missing(res, send);
      const [, id, action] = match;
      const clip = this.files.get(id);
      if (!await this.valid(clip)) return missing(res, send);
      if (get && action === 'video') return this.stream(req, res, clip, null, { send, streamRange });
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host ||
          !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 403, { error: 'Not allowed' });
      const body = await readBody(req).catch(() => null);
      if (!body) return send(res, 400, { error: 'Invalid request' });
      if (action === 'edit' && typeof body.title === 'string' && body.title.length <= 160 &&
          typeof body.description === 'string' && body.description.length <= 2000) {
        const meta = this.metadata();
        meta[id] = { ...meta[id], title: body.title.trim(), description: body.description.trim() };
        this.saveMetadata(meta);
        return send(res, 200, meta[id]);
      }
      if (action === 'trim') {
        if (!this.metadata()[id]?.ready || this.converting) return send(res, 409, { error: 'Wait for clip preparation to finish.' });
        const { start, end, title, mute } = body;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.25 ||
            typeof title !== 'string' || !title.trim() || title.length > 160 || typeof mute !== 'boolean')
          return send(res, 400, { error: 'Choose a title and at least 0.25 seconds.' });
        try {
          const result = await this.convert(clip, { start, end, title: title.trim(), mute });
          return send(res, 201, result);
        } catch (e) {
          if (e instanceof RangeError) return send(res, 400, { error: 'Check the end time.' });
          return send(res, 500, { error: 'Export failed. Check encoder and disk space. Recording kept.' });
        }
      }
      if (action === 'convert') {
        if (Date.now() - Math.max(clip.time, clip.changed) < 30000) return send(res, 409, { error: 'Wait for the file to settle.' });
        if (this.converting) return send(res, 409, { error: 'Another clip is converting.' });
        if (!this.metadata()[id]?.ready) await this.convert(clip);
        return send(res, 200, { compatible: true });
      }
      if (action === 'revoke') {
        this.revoke(id);
        return send(res, 200, { expires: null, url: null });
      }
      if (action === 'share' && [1, 24, 168].includes(body.hours)) {
        if (!base) return send(res, 409, { error: 'Turn on outside sharing first.' });
        if (!this.metadata()[id]?.ready) return send(res, 409, { error: 'Wait for the streaming MP4 to finish.' });
        this.revoke(id);
        const token = crypto.randomBytes(32).toString('base64url');
        const ms = body.hours * 3600000;
        const expires = Date.now() + ms;
        const link = { token, expires, clip, responses: new Set(),
          timer: setTimeout(() => this.revoke(id), ms).unref() };
        this.links.set(id, link);
        this.tokens.set(token, link);
        return send(res, 200, { expires, url: base + '/clip/' + token });
      }
      return send(res, 400, { error: 'Invalid clip request' });
    } catch {
      return send(res, 500, { error: 'Could not process clip. Check the file and available disk space.' });
    }
  }

  async shared(req, res, token, helpers) {
    const link = this.tokens.get(token);
    if (!link || link.expires <= Date.now() || !['GET', 'HEAD'].includes(req.method)) return missing(res, helpers.send);
    if (link.responses.size >= 12) return helpers.send(res, 429, 'Too many streams');
    link.responses.add(res);
    res.once('close', () => link.responses.delete(res));
    return this.stream(req, res, link.clip, link, helpers);
  }

  async stream(req, res, clip, link, { send, streamRange }) {
    let handle;
    try {
      if (!await this.valid(clip)) return missing(res, send);
      const file = clip.file;
      handle = await fsp.open(file, 'r');
      const st = await handle.stat();
      if (res.destroyed || !st.isFile() || st.nlink !== 1 ||
          fingerprint(st) !== clip.stamp ||
          (link && (this.links.get(clip.id) !== link || link.expires <= Date.now()))) return missing(res, send);
      const types = { '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
        '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv', '.ts': 'video/mp2t', '.m2ts': 'video/mp2t',
        '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg', '.flv': 'video/x-flv' };
      streamRange(req, res, file, st, {
        'Content-Type': types[path.extname(file).toLowerCase()] || 'video/mp4', 'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; media-src 'self'; frame-ancestors 'none'",
      }, handle);
      if (!res.writableEnded) handle = null; // stream owns the open file
    } catch {
      if (!res.headersSent) missing(res, send);
      else res.destroy();
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }
}
module.exports = { Clips, isLocal };
