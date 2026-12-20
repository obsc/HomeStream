# HomeStream

HomeStream serves movies, shows, and home videos from folders on your computer. Start an episode on your phone, pick your profile on the TV, and resume where you left off. For a movie night with friends, start a Watch Party. For a single highlight, send a temporary clip link.

![Selecting Home, opening the library, and scrolling down to the Movies shelf](docs/media/browse.gif)

[Setup](#setup) · [Profiles](#profiles) · [Profile customization](#profile-customization) · [Kids](#kids) · [Subtitles](#subtitles) · [Control Center](#control-center) · [Game Clips](#game-clips) · [Sharing](#sharing) · [Watch Party](#watch-party) · [Samsung TV](#samsung-tv)

## Setup

### Windows

1. Download or clone this repository into a folder where you have room for the library cache.
2. Run [setup.bat](setup.bat). It uses WinGet to install missing tools, asks for your media folder, and sets up the tray app. The firewall prompt allows port `8420` on private networks.
3. Open [HomeStream](http://localhost:8420/) on the host. For a phone on the same Wi-Fi, right-click the tray icon and choose **Copy address for phones**.

### Manual setup on Windows, macOS, or Linux

Install Node.js 20 or newer and FFmpeg 6 or newer. Check that `node -v`, `ffmpeg -version`, and `ffprobe -version` work in your terminal. The core server needs no npm packages.

Copy [config.example.json](config.example.json) to `config.json` in the project folder. Set `mediaDirs` to the folders you want HomeStream to scan. For example, a Linux host with an external drive could use this minimal configuration.

```json
{
  "mediaDirs": ["/mnt/media"],
  "optimize": "cache",
  "cacheLimitGB": 20
}
```

Run `node server.js` from the project folder. Open [http://localhost:8420](http://localhost:8420) on that computer or `http://<host-lan-ip>:8420` on another device. Use Safari on iPhone or iPad and Chrome on Android. Keep the host awake while anyone is watching.

### Organize your files

HomeStream watches subfolders and waits for downloads to finish. A release year helps match movies. Use season and episode numbers such as `S01E02` to group a series. If a title matches the wrong release, open its details on your home network and choose **Wrong title?**.

```text
Media/
├── Movies/
│   ├── Afterglow (2025).mp4
│   ├── Afterglow (2025).en.srt
│   ├── Afterglow (2025).ko.srt
│   └── Afterglow (2025).zh.srt
├── TV Shows/
│   └── Low Tide/Season 01/Low Tide S01E02.mkv
└── Anime/
    └── Orbit/Season 01/Orbit S01E01.mkv
```

Add an optional [TMDB API key](https://www.themoviedb.org/settings/api) under `tmdbApiKey` for artwork and episode details. Metadata and subtitle searches can send title or release information to outside providers.

## Profiles

Pick a profile when you open HomeStream. **Add profile** starts a fresh watch history. Each group can have up to eight profiles. Devices on the home network and the remote owner account share the home group. Other remote accounts each get their own group.

### Profile customization

Open **Manage profiles** in a browser to pick one of 30 animal portraits. Choose an accent color and default audio and subtitle languages. HomeStream accepts preset pictures only. A track you choose for a show takes priority over the profile default. Click your portrait to switch profiles. A fresh visit or reload opens the picker. On the host, the **Home Stream** link and browser Back both keep your selection when you return from Control Center or Game Clips in the same tab.

Profiles separate watch history. Anyone on your home network can pick a home profile, so use [Sharing](#sharing) accounts to control outside access.

![All 30 animal portraits and profile settings](docs/media/portraits.png)

### Browse the library

Use the bars below the featured title to switch movies. Hover over a poster or focus it with the keyboard to play it, see details, or save it. On touchscreens, tap a poster to open the same actions. If your device requests reduced motion, HomeStream keeps the featured title still.

### Kids

Choose **Browse → Kids’ Movies** or **Kids’ Shows**. Both also have tabs on Samsung TV. Movies include G titles and PG titles tagged Family. Shows include TV-Y, TV-Y7, TV-Y7-FV, TV-G and Family titles rated TV-PG. HomeStream adds matches automatically, wherever you keep your files. These are browsing shortcuts. Kids can still reach the full library.

### Collections

Open **Browse** for Movies, TV Shows and Anime. Under **Collections**, choose **Marvel Cinematic Universe** to explore titles matched by studio or the built-in timeline in chronological or release order.

### My List

An empty **My List** shows a tip under the heading. Select **+ My List** on a title to save it for this profile. Open **My List** in the browser or find the shelf on the TV home screen. Open a saved title to remove it. Changes sync through the server when you reload the library.

### Timeline previews

Hover over the player timeline or drag the handle to see a nearby frame. Release to seek. Samsung TV shows a preview when you use the remote to seek. Native device players use their own controls. If the server is busy, you can still seek by time.

## Subtitles

Open the subtitle menu during playback and check up to two languages. You can watch with English and Korean while someone else in the same Watch Party uses Chinese. Audio selection is individual too.

![Selecting English, adding Chinese, and watching with both lines visible](docs/media/dual-subtitles.gif)

HomeStream reads embedded tracks and matching `.srt`, `.vtt`, `.ass`, or `.ssa` files. Keep the video filename up to its extension and append a language code as in the example above. Use `.zh-Hans` or `.zh-Hant` to distinguish Simplified and Traditional Chinese.

On Windows hosts, the background timing check compares subtitle cues with speech activity without transcribing the audio. It accounts for translations that split or combine lines. It yields during playback and resumes from saved progress. A checked video can have several tracks and may need no corrections.

- Corrections for embedded tracks live in `data/subs-corrected/`. The video stays intact.
- When the timing worker rewrites an eligible subtitle file, it backs up the previous timing in `data/subs-timing-backup/`.
- Check `data/subs-timing-report.txt` for uncertain matches. Set `"subtitleTiming": false` in `config.json` to disable the pass.

## Control Center

On the host, use the top bar to switch between Control Center and Game Clips or select HomeStream to return to the library. From the library, open the activity icon at the bottom right of the library or go to [Control Center](http://localhost:8420/control). It refreshes every five seconds.

![Control Center showing sample CPU and memory use, subtitle timing, local translation, media preparation, and pending counts](docs/media/control.png)

The charts keep up to an hour of CPU, NVIDIA GPU, memory, media traffic, and free space readings in memory. Hover over a chart to inspect a sample. Restarting clears the history. Time estimates use progress observed while Control Center is open. They need at least 15 seconds of measurements and can change with the workload.

Expand **Pending** to see upcoming titles. Timing counts videos. The checked and corrected totals count individual tracks since the last restart. Translation counts completed requests, including results flagged for review. The optional translation worker runs separately. The local model indicator uses recent log activity, so the first pending title may differ from the one in progress.

CPU, GPU, and memory readings cover the host computer. **Pause preparation** requeues unfinished media preparation. Playback and clip exports continue. **Clear idle cache** removes older prepared copies and leaves original media and clips alone.

## Game Clips

**Put copies in `Media/Game Clips/` inside the HomeStream project.** This folder stays in the same place even if you point `mediaDirs` at another drive. HomeStream automatically prepares recordings as H.264 MP4 files up to 1080p with AAC audio when present. Successful conversion can replace the file you put there.

If conversion fails, check that the recording has at most one audio track and no embedded subtitles. Trimming needs a hardware encoder or `allowSoftwareTranscode` enabled.

1. On the host, click the gamepad at the bottom right of the library or open [Game Clips Studio](http://localhost:8420/clips). Select a recording to watch it. The display title and description are private.
2. Open **Trim a highlight**. Drag the markers or pause and use **Set start** and **Set end**. Preview the cut and optionally remove audio.
3. Choose **Save as new clip**. Trimming keeps the prepared recording and its links intact.
4. To share only the highlight, select the new clip. With [outside sharing](#sharing) enabled, choose **1 hour**, **24 hours**, or **7 days**, then **Create link**.

![Game Clips Studio with a sample recording trimmed from 16 to 42 seconds](docs/media/clips.png)

Anyone with the URL can watch or save that clip. The link grants no library access. **Revoke** stops access through the link. Creating another link for the same clip replaces the previous one. Restarting HomeStream expires every clip link. Copies someone already saved remain on their device.

## Sharing

Outside access starts off. On a trusted home network, open **Sharing**, enter your [DuckDNS](https://www.duckdns.org/) subdomain and token, and turn on **Share outside my home**. Create a separate account for each person who needs library access. Mark only the owner account **This is me**.

HomeStream requests a Let's Encrypt certificate and serves HTTPS on port `8443`. Follow the router instructions in Sharing if automatic port mapping fails. Test the generated address on mobile data. Some routers refuse connections to their own public address from inside the house.

Keep port `8420` private. Devices on the home network can change Sharing settings and reveal saved passwords. Only the host computer can open Control Center and Game Clips Studio. Keep `config.json`, `data/`, media, and TV signing certificates out of Git.

## Watch Party

Select **Watch Party** and start a room. Send the invite to your guests, then play a title. Guests enter a name and join the host's playback. The room keeps playback in sync. Chat messages float up over the video and fade out. You can still read them in Stream Chat. Ending the party expires the invite.

![Messages rise over Low Tide and fade while the conversation stays visible in Stream Chat](docs/media/watch-party-floating-chat.gif)

Run `node tools/fetch-7tv.js` once to download an optional emote pack. HomeStream then serves the files locally.

## Samsung TV

Preview the [TV interface](http://localhost:8420/tv/index.html) with the arrow keys, Enter, and Backspace. On a Samsung Tizen TV, use the remote to pick or create a profile.

![Moving the TV remote focus between profiles and Add profile](docs/media/samsung-tv.gif)

On the TV, open **Apps**, enter `12345`, and enable Developer Mode. Enter the Windows PC's LAN address as the host and restart the TV. From PowerShell in the project folder, replace the placeholder with your TV's address and run the installer.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\tv\install-tv.ps1 -TvIp <TV_LAN_IP>
```

Keep `tools/tv/cert/` for signing updates. The installed app loads its interface from HomeStream at launch.

## Playback and storage

HomeStream plays the original video when the device supports it. FFmpeg can move compatible streams into another container or re-encode incompatible video. An MP4 file can contain different codecs, so the extension alone doesn't guarantee playback.

| Setting in `config.json` | What it changes |
| --- | --- |
| `optimize` | `"cache"` keeps prepared MP4 copies. `"off"` disables background media preparation. `"replace"` can delete the original MKV after conversion. |
| `cacheDir` | Choose another location for prepared files. The default is `data/optimized/`. |
| `cacheLimitGB` / `minFreeGB` | The example config allows 300 GB of prepared files and reserves 50 GB of free space. |
| `allowSoftwareTranscode` | Set to `true` to allow CPU encoding when hardware encoding is unavailable. |
| `rescanMinutes` | The example schedules a full library scan every 10 minutes. |
| `language` | Sets the metadata language. The example uses `en-US`. |

See [AGENTS.md](AGENTS.md) for service setup, operating checks, and maintenance. The images above use fictional titles, sample activity, and staged UI sequences.
