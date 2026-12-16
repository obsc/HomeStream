'use strict';
// Styled (ASS/SSA) subtitles, for the in-browser renderer: the original script of a track and the fonts
// the release ships with (MKV/MKS attachments). Both are made on first request and kept in the data folder.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ff = require('./ffmpeg');

const FONT_EXT = /\.(ttf|otf|ttc|woff2?)$/i;
const FONT_MIME = /font|truetype|opentype|sfnt/i;
const FONT_FILE = /^[0-9a-f]{32}\.(ttf|otf|ttc|woff2?)$/;
const ASS_NAME = /^(m?)(\d+)\.ass$/;
// First bytes of the font formats libass reads.
const MAGIC = { '00010000': 'ttf', '74727565': 'ttf', '4f54544f': 'otf', '74746366': 'ttc', '774f4646': 'woff', '774f4632': 'woff2' };

const isStyled = (s) => !!s && (s.codec === 'ass' || s.codec === 'ssa');

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

class Styled {
  constructor(cfg) {
    this.cfg = cfg;
    this.fontsDir = path.join(cfg.dataDir, 'fonts');
    this.pending = new Map(); // output path -> promise, so two requests don't extract the same thing twice
  }

  /** Font file served at /fonts/<name>, or null. */
  fontPath(name) { return FONT_FILE.test(name) ? path.join(this.fontsDir, name) : null; }

  once(key, fn) {
    if (!this.pending.has(key)) this.pending.set(key, fn().finally(() => this.pending.delete(key)));
    return this.pending.get(key);
  }

  /** Path of <subsDir>/<name> ("3.ass" from the file itself, "m3.ass" from its .mks), extracted if needed; null if there's no such styled track. */
  async ass(f, subsDir, name) {
    const m = ASS_NAME.exec(name);
    if (!m) return null;
    const fromMks = m[1] === 'm';
    const idx = Number(m[2]);
    const list = fromMks ? (f.sidecar && f.sidecar.subtitles) : (f.probe && f.probe.subtitles);
    const input = fromMks ? f.sidecar && f.sidecar.path : f.path;
    if (!input || !(list || []).some((s) => s.index === idx && isStyled(s))) return null;
    const out = path.join(subsDir, name);
    if (fs.existsSync(out)) return out;
    return this.once(out, async () => {
      fs.mkdirSync(subsDir, { recursive: true });
      const tmp = `${out}.part`;
      try {
        await ff.run(this.cfg.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-map', `0:s:${idx}`, '-c:s', 'copy', '-f', 'ass', tmp], { timeout: 60e3 });
        fs.renameSync(tmp, out);
        return out;
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* */ }
        throw e;
      }
    });
  }

  /** The fonts attached to a file (its .mks when it has one), as [{ name, url }]. Saved as <subsDir>/fonts.json. */
  async fonts(f, subsDir) {
    const out = path.join(subsDir, 'fonts.json');
    try { return JSON.parse(await fs.promises.readFile(out, 'utf8')); } catch { /* not made yet */ }
    return this.once(out, async () => {
      const input = f.sidecar ? f.sidecar.path : f.path;
      const raw = await ff.probeRaw(input);
      const atts = (raw.streams || []).filter((s) => s.codec_type === 'attachment').filter((s) => {
        const t = s.tags || {};
        return FONT_EXT.test(t.filename || '') || FONT_MIME.test(t.mimetype || '');
      });
      const list = [];
      let dumped = 0;
      if (atts.length) {
        fs.mkdirSync(this.fontsDir, { recursive: true });
        const tmpDir = fs.mkdtempSync(path.join(this.fontsDir, 'tmp-'));
        try {
          // Our own file names for each attachment (never the names inside the file).
          const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
          atts.forEach((s, i) => args.push(`-dump_attachment:${s.index}`, path.join(tmpDir, `${i}.bin`)));
          args.push('-i', input);
          // ffmpeg saves attachments while opening the input, then stops because no output was given.
          await ff.run(this.cfg.ffmpegPath, args, { timeout: 60e3 }).catch(() => {});
          for (let i = 0; i < atts.length; i++) {
            const s = atts[i];
            const file = path.join(tmpDir, `${i}.bin`);
            let data; try { data = await fs.promises.readFile(file); } catch { continue; }
            dumped++;
            const kind = MAGIC[data.subarray(0, 4).toString('hex')];
            if (!kind) continue;
            const name = `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)}.${kind}`;
            const dest = path.join(this.fontsDir, name);
            if (!fs.existsSync(dest)) {
              try { await fs.promises.rename(file, dest); } catch (e) { if (!fs.existsSync(dest)) throw e; }
            }
            list.push({ name: String((s.tags || {}).filename || name).slice(0, 120), url: `/fonts/${name}` });
          }
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        // If attachments existed but ffmpeg dumped zero files (transient I/O or timeout), don't permanently cache [].
        if (dumped === 0) return list;
      }
      fs.mkdirSync(subsDir, { recursive: true });
      writeAtomic(out, JSON.stringify(list));
      return list;
    });
  }
}

module.exports = { Styled, isStyled };
