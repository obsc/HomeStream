# HomeStream

**A fast, lightweight, self-hosted personal home media server with a modern streaming interface for watching your own media — solo or together with friends.**

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/Core%20Dependencies-0-brightgreen)
![Self-Hosted](https://img.shields.io/badge/Hosting-100%25%20Self--Hosted-ff5a3c)
![Platforms](https://img.shields.io/badge/Clients-Web%20%7C%20iOS%20%7C%20Android%20%7C%20Samsung%20TV-2b7fff)

HomeStream turns any folder of movies, TV shows, and anime on your PC, Mac, Linux box, or Raspberry Pi into a private, Netflix-style streaming app. Everything stays on your hardware — no subscriptions, no third-party relay servers, and no quality loss when your device can direct-play the file.

> **Deploying with an AI Agent?** See [**AGENTS.md**](AGENTS.md) for a step-by-step deployment, configuration, media placement, and operations manual designed specifically for AI agents.

---

## Feature Showcase

### Browse, Search & Instant Episode Details
Auto-organizes your media folder into **Continue Watching**, **Movies**, **TV Shows**, **Anime**, **Critically Acclaimed**, and **MCU** rows with artwork, episode stills, and metadata cached in RAM for instant loading.

![HomeStream Browse & Instant Details](docs/media/browse.gif)

### Watch Party — Watch Together with Friends in Sub-Second Sync
Host a live **Watch Party** from any device and invite friends with a one-time link or HomeStream account. Features sub-second Server-Sent Events (SSE) playback sync, a collapsible Kick/Twitch-style docked **Stream Chat**, **Users in Chat** panel, locally hosted **7TV animated emotes** (`:autocomplete` + Discord-style picker), and toggleable **floating danmaku reactions**.

![HomeStream Watch Party with Docked Stream Chat & 7TV Emotes](docs/media/watch-party.gif)

### Dual Subtitles, Styled Anime (ASS) & Netflix-Style Skip Opening
Display **up to two subtitle languages simultaneously** (e.g. English + Chinese or English + Korean) sized proportionally to the painted video frame, render original anime `.ass` fonts/signs via WebAssembly libass (JASSUB), switch audio tracks per viewer, and jump past intros with automatic chapter-based **Skip Opening** and **Next Episode** prompts.

![HomeStream dual subtitles (English + Chinese) and Skip Opening](docs/media/dual-subtitles.gif)

### Native 10-Foot Samsung TV App
Includes a remote-driven 1920×1080 app for Samsung Smart TVs (2018 Tizen 4.0 through modern Tizen) with AVPlay 4K HDR10 playback, Watch Party sync + floating chat overlays, dual subtitles, and automatic over-the-air UI updates from your server.

![HomeStream Samsung TV app navigated with the remote](docs/media/samsung-tv.gif)


---

## Why HomeStream?

| Area | What HomeStream Does |
|---|---|
| **Watch Parties** | One-click hosting, shareable 256-bit invite links (up to 10 viewers), sub-second SSE sync with smooth playback-rate drift correction, docked auto-resizing Stream Chat, local 7TV animated emotes in RAM, floating chat/emote overlays, and independent per-viewer audio & subtitles. |
| **Original Quality First** | Direct-plays MP4/HEVC/H.264/AV1 untouched whenever the client supports it. Losslessly re-wraps MKVs on the fly (or in the background) without re-encoding video, and only touches GPU encoding (`NVENC` / `QSV` / `AMF` / `VideoToolbox`) when a device cannot decode a codec or a bandwidth cap is set. |
| **Multi-Language Subtitles** | Automatic extraction of embedded MKV/MP4 subtitles, WebAssembly OCR for Blu-ray PGS picture subtitles, full styled `.ass` rendering via JASSUB, simultaneous dual-language display, automatic missing-subtitle fetching & voice-timing alignment, and remembered per-show preferences. |
| **Instant Performance** | Posters, 480px WebP thumbnails, episode stills, metadata, and 7TV emotes are cached in RAM; hover-prefetch opens details in 0 ms; Brotli/gzip compression and HTTP/2 multiplexing accelerate remote loading. |
| **Safe Outside-the-Home Sharing** | Built-in HTTPS + HTTP/2 server (port `8443`), automatic Let's Encrypt TLS certificates via DuckDNS, UPnP port mapping, per-friend accounts with separate watch progress, brute-force lockouts, and a strict LAN-only boundary for all admin settings. |
| **Zero-Dependency Core** | Runs directly on Node.js + FFmpeg with zero `npm install` steps for the server — lightweight enough for a home PC or low-power Linux box / Raspberry Pi. |

---

## Supported Devices

| Device | How to Watch | Highlights |
|---|---|---|
| **Windows / macOS / Linux** | Any modern browser (`http://<host>:8420`) | Direct play, live HLS remux, styled `.ass`, dual subtitles, docked Watch Party chat |
| **iPhone / iPad** | Safari → Share → **Add to Home Screen** | Full-screen PWA, native HEVC/HDR/Dolby Vision, AirPlay with automatic TV fallback, mobile Watch Party chat |
| **Android** | Chrome / PWA | Direct play + smart HEVC/AV1 picture fallback check, dual subtitles, mobile Watch Party chat |
| **Samsung Smart TV (Tizen 4.0+)** | Installed lightweight shell (`tools/tv/`) | Remote-navigated 10-foot UI, AVPlay 4K HDR10, dual subtitles, Watch Party sync + floating emotes |

---

## Quick Start

### Prerequisites
- **Node.js 20+** ([nodejs.org](https://nodejs.org))
- **FFmpeg & FFprobe** on `PATH` (installed automatically by `setup.bat` on Windows)
- *(Optional)* A free **TMDB API key** from [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api) for posters, backdrops, ratings, and episode stills

### Windows (1-Click Setup)
1. Clone this repository into a folder with spare disk space (e.g., `D:\HomeStream`).
2. Double-click **`setup.bat`**. It installs Node.js & FFmpeg if missing, creates `config.json`, prompts for your media folder and TMDB key, adds a Private firewall rule for port `8420`, and launches HomeStream in the system tray.
3. *(Optional)* Fetch the local 7TV emote pack for Watch Parties:
   ```cmd
   node tools/fetch-7tv.js
   ```
4. Open **`http://localhost:8420`** (or right-click the tray icon → **Copy address for phones**).

### macOS / Linux / Raspberry Pi
```bash
git clone https://github.com/<owner>/HomeStream.git
cd HomeStream
cp config.example.json config.json
# Edit config.json to set mediaDirs and optional tmdbApiKey
node tools/fetch-7tv.js        # Optional: download 100 local 7TV emotes
node server.js
```
Open **`http://<your-lan-ip>:8420`** on any device on your home network.

---

## Where to Put Your Media

Point `mediaDirs` in `config.json` at one or more folders (for example `Media/`). HomeStream recursively watches those folders — new downloads appear automatically once they finish writing, and deleted files disappear cleanly.

```text
Media/
├── Movies/
│   └── Dune Part Two (2024)/
│       ├── Dune.Part.Two.2024.2160p.mp4
│       ├── Dune.Part.Two.2024.2160p.en.srt
│       └── Dune.Part.Two.2024.2160p.zh.srt
├── TV Shows/
│   └── Breaking Bad/
│       └── Season 01/
│           ├── Breaking.Bad.S01E01.Pilot.mkv
│           └── Breaking.Bad.S01E02.mkv
└── Anime/
    └── Frieren Beyond Journey's End/
        └── Season 01/
            ├── Frieren - S01E01.mkv
            └── Frieren - S01E02.mkv
```

- **Shows & Anime:** Standard `S01E01`, `1x01`, and common anime fansub naming (`[Group] Show - 05.mkv`) are recognized automatically. Shows placed under an `Anime/` folder or tagged as Japanese animation on TMDB populate the **Anime** tab.
- **Sidecar Subtitles:** Drop `.srt`, `.vtt`, `.ass`, or `.ssa` files beside any video with a language suffix (`.en.srt`, `.zh.srt`, `.zh-Hant.srt`, `.ko.srt`, `.ja.srt`).
- **Wrong Match?** Open the title on your home network and click **Wrong title? / Fix the title**.

---

## Deploying with an AI Agent

HomeStream ships with [**AGENTS.md**](AGENTS.md) — a complete operational playbook for AI agents covering installation, `config.json` tuning, media organization, `systemd`/Windows tray deployment, outside sharing, Samsung TV packaging, and safe maintenance rules.

To have an AI agent deploy HomeStream for you, point it at this repository and say:

> *"Read `AGENTS.md` in this repo, deploy HomeStream on this machine, point `mediaDirs` to `<your media folder>`, fetch the local 7TV emotes, start the server, and verify `/api/status` and `/api/library`."*

---

## Watch From Outside Your Home

Outside access is **off by default**. To share with friends or watch while traveling:
1. Open HomeStream on your home network and click **Sharing** (top right).
2. Add a free [DuckDNS](https://www.duckdns.org) domain + token, then create accounts (your own + one per friend).
3. Flip **Share outside my home** ON — HomeStream automatically obtains a Let's Encrypt certificate, starts HTTPS/HTTP2 on port `8443`, and maps the port via UPnP (or shows manual router port-forwarding instructions).

**Security model:**
- Outside traffic is isolated to an authenticated HTTPS-only gate (`lib/remote.js`); admin routes, rescans, and account management are strictly LAN-only.
- Passwords use salted `scrypt` hashes; invite links use 256-bit in-memory tokens that only grant access to the currently playing Watch Party title (`/pm/<key>/...`) and expire automatically when the party ends.
- Brute-force IP lockouts and global pause thresholds protect against credential guessing.

---

## Samsung Smart TV App

1. On the TV: open **Apps** → press `1 2 3 4 5` on the remote → turn **Developer Mode** ON → enter your server's LAN IP → restart the TV.
2. From PowerShell on Windows:
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\tv\install-tv.ps1 -TvIp <TV_LAN_IP>
   ```
3. Preview the TV interface in any desktop browser at `http://localhost:8420/tv/index.html` (arrow keys, Enter, Backspace).

---

## Configuration (`config.json`)

Copy `config.example.json` to `config.json` (never commit `config.json`):

| Setting | Description | Default |
|---|---|---|
| `mediaDirs` | Folders to watch recursively for media | `["D:/Downloads/Media"]` |
| `port` | Local HTTP server port | `8420` |
| `tmdbApiKey` | Free TMDB v3 API key for posters & metadata | `""` |
| `language` | Metadata language | `"en-US"` |
| `optimize` | `"cache"` (lossless iPhone MP4 copies), `"replace"` (convert MKVs in place), or `"off"` (zero extra disk) | `"cache"` |
| `cacheLimitGB` | Max size of `data/optimized` cache (`0` = unlimited) | `300` |
| `minFreeGB` | Minimum free disk space preserved before pruning | `50` |
| `rescanMinutes` | Periodic full-library reconcile interval | `10` |
| `allowSoftwareTranscode` | Enable CPU `libx264` fallback when no GPU encoder exists | `false` |

---

## Optional Utilities (`tools/`)

- `node tools/fetch-7tv.js` — Downloads top 100 static & animated 7TV emotes into `public/emotes/` for local RAM serving.
- `node tools/convert-universal.js` — Overnight batch converter turning AV1 or huge Blu-ray remuxes into universal MP4s (auto-pauses whenever anyone watches).
- `node tools/crop-detect.js` — Detects baked-in letterbox bars so subtitles always sit cleanly inside the picture.
- `node lib/subfetch.js` / `lib/timing.js` — Background subtitle discovery & voice-based timing alignment.

---

## Privacy & Git Hygiene

All personal media (`Media/`), runtime caches/logs/accounts/TLS keys (`data/`), local configuration (`config.json`), TV signing certificates (`tools/tv/cert/`), and large third-party models/SDKs are excluded via [`.gitignore`](.gitignore).
