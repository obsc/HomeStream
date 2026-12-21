'use strict';
// Compact, portable WebP artwork variants kept in <mediaRoot>/.homestream/webp alongside the original JPEGs/PNGs.
// Originals are never modified; clients advertising Accept: image/webp (Chrome, Edge, Android, iOS 14+ Safari,
// Samsung Tizen 4.0+/9.0+) receive 2x-15x smaller WebP images (and 12x-30x smaller 480px card backdrops for
// Continue Watching & Watch Party cards), cutting both WAN bandwidth and in-memory RAM footprint dramatically.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const MIN_BYTES = 4096; // tiny files (<4 KB) are already instant; don't bother re-encoding

function profileFor(name, variant) {
  if (variant === 'card' && name.startsWith('backdrop-')) return { out: `card-${name.replace(/\.[^.]+$/, '')}.webp`, maxW: 480, q: 74 };
  if (variant === 'thumb') return { out: `thumb-${name.replace(/\.[^.]+$/, '')}.webp`, maxW: 300, q: 74 };
  const base = name.replace(/\.[^.]+$/, '');
  if (name.startsWith('poster-')) return { out: `${base}.webp`, maxW: 300, q: 74 };
  if (name.startsWith('backdrop-')) return { out: `${base}.webp`, maxW: 1280, q: 72 };
  if (name.startsWith('logo-')) return { out: `${base}.webp`, maxW: 400, q: 80 };
  if (name.startsWith('still-')) return { out: `${base}.webp`, maxW: 300, q: 74 };
  return { out: `${base}.webp`, maxW: 640, q: 75 };
}

class WebpCache {
  constructor(cfg) {
    this.cfg = cfg;
    this.dir = cfg.webpDir || path.join(cfg.dataDir, 'webp');
    this.ready = new Set(); // filenames already built in this.dir (O(1) lookup, 0 syscalls per request)
    this.skipped = new Set(); // tiny/unreadable files (<4 KB or corrupt) that should not churn ffmpeg repeatedly
    this.pending = new Set();
    this.queue = [];
    this.running = 0;
    this.maxConc = 2;
    this.tmpSeq = 0;
    this.onMade = null;
    this.streaming = () => false;
    this.warmTimer = null;
    this.pumpTimer = null;
    this.warming = false;
    this.warmAgainArgs = null;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      for (const n of fs.readdirSync(this.dir)) {
        if (n.endsWith('.part.webp')) { try { fs.unlinkSync(path.join(this.dir, n)); } catch { /* */ } }
        else if (n.endsWith('.webp')) this.ready.add(n);
      }
    } catch { /* empty */ }
  }

  /** Fast O(1) lookup: returns full path to existing WebP file or null if not built yet. */
  resolve(name, variant = '') {
    const p = profileFor(name, variant);
    return this.ready.has(p.out) ? path.join(this.dir, p.out) : null;
  }

  /** Queue background WebP generation for one image (deduplicated; does not block the caller). */
  enqueue(srcPath, name, variant = '', high = false) {
    if (this.cfg.directOnly) return;
    const p = profileFor(name, variant);
    if (this.ready.has(p.out) || this.skipped.has(p.out) || this.pending.has(p.out)) return;
    this.pending.add(p.out);
    const job = { srcPath, ...p };
    if (high) this.queue.unshift(job); else this.queue.push(job);
    this._pump();
  }

  _pump() {
    while (this.running < this.maxConc && this.queue.length) {
      if (this.streaming()) {
        if (!this.pumpTimer) {
          this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this._pump(); }, 15e3);
          if (this.pumpTimer.unref) this.pumpTimer.unref();
        }
        return;
      }
      const job = this.queue.shift();
      this.running++;
      this._convert(job).finally(() => {
        this.running--;
        this.pending.delete(job.out);
        setImmediate(() => this._pump());
      });
    }
  }

  async _convert(job) {
    const dest = path.join(this.dir, job.out);
    if (this.ready.has(job.out) || this.skipped.has(job.out)) return;
    let st;
    try { st = await fsp.stat(job.srcPath); } catch { return; }
    if (!st.isFile() || st.size < MIN_BYTES) { this.skipped.add(job.out); return; }
    const tmp = path.join(this.dir, `${job.out.slice(0, -5)}.${process.pid}.${++this.tmpSeq}.part.webp`);
    const vf = `scale='min(${job.maxW},iw)':-2:flags=lanczos`;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '1', '-i', job.srcPath, '-vf', vf, '-c:v', 'libwebp', '-quality', String(job.q), '-compression_level', '4', tmp];
    const ok = await new Promise((resolve) => {
      const child = spawn(this.cfg.ffmpegPath, args, { windowsHide: true, stdio: 'ignore' });
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); } catch { /* */ }
      const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } }, 30e3);
      child.on('error', () => { clearTimeout(timer); resolve(false); });
      child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
    if (!ok) { try { await fsp.unlink(tmp); } catch { /* */ } this.skipped.add(job.out); return; }
    try {
      const outSt = await fsp.stat(tmp);
      if (outSt.size > 0) {
        await fsp.rename(tmp, dest);
        this.ready.add(job.out);
        if (this.onMade) this.onMade(dest, job.out);
      } else {
        await fsp.unlink(tmp);
        this.skipped.add(job.out);
      }
    } catch { try { await fsp.unlink(tmp); } catch { /* */ } }
  }

  /** Background sweep: converts Home artwork first (posters, logos, card + hero backdrops), then episode stills/thumbs. */
  warmLibrary(lib, opts = {}) {
    if (this.cfg.directOnly) return;
    const { imagesDir, thumbsDir, thumbNameFor, delay = 8e3, onPhase1Done = null, onDone = null } = opts;
    clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(async () => {
      if (this.warming) { this.warmAgainArgs = { lib, opts }; return; }
      this.warming = true;
      try {
        const items = Object.values(lib.db.items);
        const phase1 = [];
        const phase2 = [];
        const seen = new Set();
        const add = (list, srcPath, name, variant = '') => {
          if (!name) return;
          const p = profileFor(name, variant);
          if (this.ready.has(p.out) || seen.has(p.out)) return;
          seen.add(p.out);
          list.push({ srcPath, name, variant, out: p.out });
        };
        // Phase 1: Home artwork (posters, logos, 480px card backdrops, 1280px hero backdrops, season posters)
        for (const it of items) {
          const m = it.meta || {};
          if (m.poster) add(phase1, path.join(imagesDir, m.poster), m.poster);
          if (m.logo) add(phase1, path.join(imagesDir, m.logo), m.logo);
          if (m.backdrop) {
            add(phase1, path.join(imagesDir, m.backdrop), m.backdrop, 'card');
            add(phase1, path.join(imagesDir, m.backdrop), m.backdrop);
          }
          for (const s of Object.values(it.seasons || {})) if (s && s.poster) add(phase1, path.join(imagesDir, s.poster), s.poster);
          for (const fl of Object.values(it.films || {})) {
            if (fl && fl.meta && fl.meta.backdrop) {
              add(phase1, path.join(imagesDir, fl.meta.backdrop), fl.meta.backdrop, 'card');
              add(phase1, path.join(imagesDir, fl.meta.backdrop), fl.meta.backdrop);
            }
          }
        }
        // Phase 2: Episode preview stills & extracted thumbs (recently watched shows first)
        const recentAt = (it) => {
          let best = 0;
          for (const f of lib.filesFor(it.key)) {
            const pr = lib.progress[f.id];
            best = Math.max(best, f.lastPlayed || 0, (pr && pr.updatedAt) || 0, f.addedAt || 0);
          }
          return best;
        };
        let thumbSet = new Set();
        try { thumbSet = new Set(await fsp.readdir(thumbsDir)); } catch { /* none */ }
        for (const it of items.filter((x) => x.type === 'show').sort((a, b) => recentAt(b) - recentAt(a))) {
          for (const s of Object.values(it.seasons || {})) {
            for (const ep of Object.values((s && s.episodes) || {})) {
              if (ep && ep.still) add(phase2, path.join(imagesDir, ep.still), ep.still);
            }
          }
          for (const f of lib.filesFor(it.key)) {
            const tn = thumbNameFor(f);
            if (thumbSet.has(tn)) add(phase2, path.join(thumbsDir, tn), tn, 'thumb');
          }
        }
        for (const tn of thumbSet) {
          if (tn.endsWith('.jpg') && !tn.endsWith('.part.jpg')) add(phase2, path.join(thumbsDir, tn), tn, 'thumb');
        }

        const runList = async (list) => {
          let i = 0;
          let made = 0;
          const worker = async () => {
            while (i < list.length) {
              const j = list[i++];
              if (this.ready.has(j.out) || this.skipped.has(j.out) || this.pending.has(j.out)) continue;
              while (this.streaming() || this.running >= this.maxConc) await new Promise((r) => setTimeout(r, this.streaming() ? 15e3 : 200));
              if (this.ready.has(j.out) || this.skipped.has(j.out) || this.pending.has(j.out)) continue;
              this.pending.add(j.out);
              this.running++;
              const before = this.ready.size;
              try {
                await this._convert({ srcPath: j.srcPath, ...profileFor(j.name, j.variant) });
              } finally {
                this.running--;
                this.pending.delete(j.out);
                this._pump();
              }
              if (this.ready.size > before) made++;
            }
          };
          await Promise.all(Array.from({ length: Math.min(this.maxConc, Math.max(1, list.length)) }, worker));
          return made;
        };

        const m1 = await runList(phase1);
        if (m1) console.log(`[webp] built ${m1} Home artwork WebP files (${this.ready.size} total ready)`);
        if (onPhase1Done && m1) onPhase1Done();
        const m2 = await runList(phase2);
        if (m2) console.log(`[webp] built ${m2} episode preview WebP files (${this.ready.size} total ready)`);
        if (onDone && (m1 || m2)) onDone();
      } catch (e) {
        console.error(`[webp] ${e.message}`);
      } finally {
        this.warming = false;
        if (this.warmAgainArgs) {
          const next = this.warmAgainArgs;
          this.warmAgainArgs = null;
          this.warmLibrary(next.lib, { ...next.opts, delay: 5e3 });
        }
      }
    }, delay);
    if (this.warmTimer.unref) this.warmTimer.unref();
  }

  /** Remove WebP files for deleted thumbs. */
  evictThumb(thumbName) {
    const p = profileFor(thumbName, 'thumb');
    this.skipped.delete(p.out);
    if (!this.ready.delete(p.out)) return;
    fsp.unlink(path.join(this.dir, p.out)).catch(() => {});
  }
}

module.exports = { WebpCache, profileFor };
