"""Insert the Samsung TV app's hooks into Home Stream's server.js and lib/ffmpeg.js (idempotent).

Usage: python3 tools/tv/tv_hooks.py <HomeStream folder>
Other threads edit these files too, so the hooks are applied to whatever version is current, at fixed anchors.
"""
import sys
from pathlib import Path

root = Path(sys.argv[1])


def patch(rel, edits):
    p = root / rel
    text = p.read_text(encoding='utf-8')
    changed = False
    for name, marker, anchor, new, mode in edits:
        if marker in text:
            continue
        n = text.count(anchor)
        if n != 1:
            raise SystemExit(f'{rel}: anchor for {name} found {n} times')
        if mode == 'after':
            text = text.replace(anchor, anchor + new)
        elif mode == 'before':
            text = text.replace(anchor, new + anchor)
        else:  # replace
            text = text.replace(anchor, new)
        changed = True
        print(f'{rel}: {name}')
    if changed:
        p.write_text(text, encoding='utf-8')


patch('server.js', [
    ('require', "require('./lib/tv')",
     "const { Remote } = require('./lib/remote');\n",
     "const tv = require('./lib/tv'); // the Samsung TV app\n", 'after'),
    ('cors', 'tv.cors(req, res',
     "  const [a, b, c] = parts;\n",
     "  if (!ctx.remote && tv.cors(req, res, a, b)) return; // the Samsung TV app's requests (lib/tv.js)\n", 'after'),
    ('caps', 'caps.tv = true',
     "  const caps = { hevc: flag(q.hevc), av1: flag(q.av1), eac3: flag(q.eac3), ac3: flag(q.ac3), flac: flag(q.flac), maxbr: Number(q.maxbr) || 0, pick: flag(q.pick) };\n",
     "  // The Samsung TV app (lib/tv.js) also plays MKVs and Opus sound as they are.\n"
     "  if (flag(q.tv)) { caps.tv = true; caps.mkv = flag(q.mkv); caps.opus = flag(q.opus); }\n", 'after'),
    ('plan', 'tv.startStream(',
     "  // A prepared (or preparing) iPhone-ready copy, if this device can play it.\n",
     "  // The Samsung TV app can't read the HLS streams below: what it can't play as is comes as one MPEG-TS stream.\n"
     "  if (caps.tv) {\n"
     "    const s = await tv.startStream(jobs, cfg, f, caps, { audioIdx, start });\n"
     "    return { ...base, kind: 'stream', mode: `${s.mode}-stream`, url: `/live/${s.sid}/stream.ts`, offset: s.offset, seekTo: 0,\n"
     "      subtitles: subtitleTracks(f, false, s.offset), audio: audioInfo(false), downscaled: s.downscaled, sent: s.sent };\n"
     "  }\n", 'before'),
    ('route', 'tv.serveStream(',
     "  if (a === 'live' && b && c && SAFE_NAME.test(c)) {\n",
     "  if (a === 'live' && b && c === 'stream.ts') return tv.serveStream(req, res, jobs, b);\n", 'before'),
])

patch('lib/ffmpeg.js', [
    ('opus', "a.codec === 'opus'",
     "  if (a.codec === 'flac') return !!caps.flac;\n",
     "  if (a.codec === 'opus') return !!caps.opus; // the Samsung TV app\n", 'after'),
    ('mkv', 'caps.mkv',
     "  if (!isMp4Container(p, file) || videoNeedsTagFix(p) || !audioFits(p, caps, audioIdx)) return { mode: 'remux' };\n",
     "  // The Samsung TV app (caps.tv) plays MKVs, and HEVC whatever its tag, as they are.\n"
     "  const containerOk = isMp4Container(p, file) || (caps.mkv && /matroska/.test(p.container));\n"
     "  if (!containerOk || (videoNeedsTagFix(p) && !caps.tv) || !audioFits(p, caps, audioIdx)) return { mode: 'remux' };\n",
     'replace'),
])
print('ok')
