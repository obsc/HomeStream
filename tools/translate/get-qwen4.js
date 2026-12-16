'use strict';
// Downloads Qwen4-35B-A3B (UD-Q3_K_XL) from Hugging Face to C:\HomeStreamModels\qwen4 and checks each file's sha256
// against the one Hugging Face lists. Continues a download that was cut off. (Kong, Dec 13 2026: "Yes, download Qwen4 again")
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const REPO = 'unsloth/Qwen4-35B-A3B-GGUF'; const DIR = 'UD-Q3_K_XL'; const OUT = 'C:\\HomeStreamModels\\qwen4';
const sha = (f) => new Promise((ok, no) => { const h = crypto.createHash('sha256'); fs.createReadStream(f, { highWaterMark: 1 << 22 }).on('data', (d) => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no); });
(async () => {
  const r = await fetch(`https://huggingface.co/api/models/${REPO}/tree/main/${DIR}`);
  if (!r.ok) throw new Error(`list: HTTP ${r.status}`);
  const files = (await r.json()).filter((x) => x.path.endsWith('.gguf'));
  console.log(files.map((f) => `${f.path} ${(f.size / 1e9).toFixed(1)} GB ${f.lfs && f.lfs.oid}`).join('\n'));
  if (!files.length || files.some((f) => !f.lfs)) throw new Error('no files listed, or no checksum for one');
  if (process.argv.includes('--list')) return;
  fs.mkdirSync(OUT, { recursive: true });
  for (const f of files) {
    const dest = path.join(OUT, path.basename(f.path)); const part = `${dest}.part`;
    if (fs.existsSync(dest)) { console.log('already there', dest); continue; }
    for (let t = 0; t < 50 && (!fs.existsSync(part) || fs.statSync(part).size < f.size); t++) {
      spawnSync('curl.exe', ['-L', '-f', '-s', '-S', '-C', '-', '--retry', '10', '--retry-delay', '5', '-o', part, `https://huggingface.co/${REPO}/resolve/main/${f.path}`], { stdio: 'inherit', windowsHide: true });
    }
    const got = await sha(part);
    if (got !== f.lfs.oid) throw new Error(`${dest}: sha256 ${got}, expected ${f.lfs.oid}`);
    fs.renameSync(part, dest);
    console.log(`${new Date().toISOString()} ${dest}: sha256 right`);
  }
  console.log('done');
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
