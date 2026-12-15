<p align="center">
  <img src="src/images/logo.png" alt="PineFetch logo" width="112" height="112" />
</p>

# PineFetch 🍍

[![Dependabot Updates](https://github.com/oliverjessner/PineFetch/actions/workflows/dependabot/dependabot-updates/badge.svg)](https://github.com/oliverjessner/PineFetch/actions/workflows/dependabot/dependabot-updates) [![CI](https://github.com/oliverjessner/PineFetch/actions/workflows/quality.yml/badge.svg)](https://github.com/oliverjessner/PineFetch/actions/workflows/quality.yml)

PineFetch is a desktop app for acquiring and analyzing videos, audio and text.<br>
It brings downloads, local files, transcripts and searchable media text into one place.<br>
Your files and saved results stay on your computer.

![PineFetch Download view with a video preview, format selector and download queue](src/images/mockups/download.webp)

Paste a link, choose a preset and a download folder, then start the queue. Add a YouTube playlist or import a TXT list when you have several links. Open a completed item in History to review its text, source details and saved files.

## What it does

- Download videos from YouTube, TikTok, Instagram and other supported platforms.
- Import local video and audio files, with managed copies or references to their original locations.
- Extract MP3 or Opus audio and create local transcripts with optional timestamps.
- Save available post captions, creator subtitles and thumbnail images beside downloads.
- Queue individual links, YouTube playlists and TXT imports.
- Search saved downloads, transcripts and captions in History.
- Organize saved content with custom colored tags and browse each tag’s content and creator accounts.
- Recognize on-screen text in videos and find recurring keywords in saved text.
- Browse creators' saved downloads and discover public profile videos.
- Load public video and account metrics on demand and keep snapshots for offline reference.

Enable **Save creator subtitles** in **Settings → Files & Metadata** to keep original subtitle tracks. Open a saved video in **History → Video Details → Subtitles** to select a language, read the original timed text or copy it.

See the [video and caption compatibility list](docs/COMPATIBILITY.md) for accepted links and caption behavior.

## Install

Available for Apple silicon Macs running macOS 11 or later. Local transcription requires macOS 14 or later; its Python runtime is included. Loading online Social Insights requires macOS 13.5 or later. Downloads require [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation).

### Homebrew

```bash
brew tap oliverjessner/tap
brew install --cask oliverjessner/tap/pinefetch
brew install yt-dlp
```

### Download

Download the macOS DMG from the [latest release](https://github.com/oliverjessner/PineFetch/releases/latest), open it and drag PineFetch to Applications. Install yt-dlp separately if it is not already available.

On first launch, choose a download folder in the Download view. If yt-dlp is not detected, set its executable path in **Settings → Diagnostics**.

To use your signed-in YouTube account, open **Settings → Browser**, select your browser, and click **Connect Browser**. Approve any system permission prompt. PineFetch checks a public video without downloading media, then saves only your browser selection. **Public access checked** means that public metadata was retrieved; **YouTube sign-in remains unverified**, including access to private, age-restricted or members-only videos. Fresh cookies are read for each YouTube download, playlist, and metadata request. Use **Disconnect** to turn authentication off.

The check distinguishes profile/storage permissions, locked databases, cookie decryption, DNS/TLS/connection problems, timeouts and rate limits, with steps to retry. Missing browser storage can also mean denied system access. On macOS, review **System Settings → Privacy & Security → Full Disk Access** for PineFetch and any Keychain prompt, then reopen the app. Only safe diagnostic categories from this check reach the interface; its profile paths, cookie values and raw tool output stay out of the UI and PineFetch log. Browser cookies do not guarantee avoiding rate limits.

Local playback may create compatible video previews in PineFetch’s cache. Unused previews are limited to **2 GiB** and **30 days since their last use**; cleanup runs at startup and once per minute. Loaded previews stay protected, including paused players, so the limit can be exceeded while they are in use. Evicted previews are recreated when needed. Original downloads are preserved; no cleanup runs in a cache directory used for History originals.

Search ignores letter case consistently across History and saved text, including `Österreich`/`ÖSTERREICH`, `Straße`/`STRASSE` and equivalent composed or decomposed accents. Accents remain significant (`cafe` does not match `café`); highlighted and copied text keeps its original spelling.

## CLI

Manage the download queue, list recent downloads and view statistics from your terminal.

```bash
/Applications/PineFetch.app/Contents/MacOS/PineFetch stats
```

See the [CLI documentation](docs/CLI.md) for all commands and options.

## Video, audio and local transcripts

Choose the best available video, video up to 1080p, MP3, Opus or a transcript with optional timestamps. Adjust transcription quality in Settings, keep the video alongside its transcript and optionally export caption TXT files and save thumbnails. Available captions and video descriptions are always stored in History.

![PineFetch Settings with category navigation, download imports and transcription quality](src/images/mockups/settings.webp)

## Queue, history and batch imports

Add individual links, paste a YouTube playlist or import a TXT list of supported links, then let the queue run or pause after the current item. History keeps completed downloads searchable and shows recorded file sizes, runtime and totals by platform. Open **Tags** in the main navigation to create, edit and browse collections, or use **Manage Tags** on a saved item. History’s **Filters** popover combines Source and Tag with existing searches; see the [tag guide](docs/TAGS.md).

Waiting jobs, their options and order, and your Auto-start/Pause choices survive
restarts. Interrupted jobs stay stopped; open their menu and choose **Queue again**
to reuse the saved options. Completed downloads are not automatically repeated.

![PineFetch History with saved downloads, search filters and download statistics](src/images/mockups/history.webp)

## Import local video and audio

Select **Download → Local File**, or **Import Files** in History. Drop files from Finder or choose **Browse files…** to select several files. PineFetch checks their media content and shows their names, sizes and media types before import.

**Copy to PineFetch folder** keeps a separate copy in your configured download folder, using a new filename if one already exists. **Keep original location** saves a reference without changing the source. If a referenced file moves, use **Locate file…** in its History details; PineFetch checks the replacement against the saved SHA-256 before restoring the reference.

Imports appear in History as **Local File**. Identical content is detected by SHA-256 even when its filename differs; open the existing entry or skip the duplicate. Playback, tags, search, keywords and transcript-based AI tools use the existing History workflows. Select **Generate transcript** or **Run OCR** to process files after import, or start these later from History. Both options start off; OCR applies to video files.

Supported containers include MP4, MOV, MKV, WebM, AVI, M4V, MP3, WAV, M4A, FLAC, AAC, OGG and OPUS, subject to the installed media tools. Import and local inspection work offline without yt-dlp and do not upload media. AI tools retain their existing setup and connectivity requirements. Local files have no online source or creator insights; import time is recorded separately from publication dates. Removing History records leaves the source files untouched.

## Saved metadata, transcripts and captions

Open a History item to inspect its source, creator, file details, transcript and available captions. Search or copy saved text, open the downloaded file or return to the original page.

In **Subtitles** or **Transcript**, select words or several segments, right-click and choose **Copy as citation**. The plain-text citation includes the exact selected wording, saved title and publishing account, language, text source, available times and original link. Without a selection, right-click a timed segment for **Copy segment as citation**. Use **Shift+F10** to open the menu from the keyboard, arrow keys to navigate, and **Escape** to close it. Ordinary **Copy** and the system copy shortcut remain available.

Choose **Copy as simple citation** for the compact format `“Selected words” 00:00:05 https://www.youtube.com/watch?v=VIDEO_ID`. It includes only the selected wording, the start timestamp rounded down to whole seconds and the original source URL. The timestamp uses source time when a reliable mapping is known, otherwise file time. Missing timestamps are reported explicitly; local files use their filename in place of a public link. The detailed citation remains available when you need timing provenance and other metadata.

Times use saved segment boundaries unless word timestamps are available. Filtered searches mark skipped segments with **[…]**. New Whisper transcripts retain segment times even when TXT exports omit timestamps; older saved text stays usable without transcription. Original subtitle times are preserved. Known file-to-source offsets are applied once. PineFetch's current fast cuts can begin at an earlier keyframe, so their requested cut position is not treated as an exact offset: generated transcripts use **file time** and the ordinary source link. Older transcripts with unknown offsets do the same. Supported YouTube video links jump to the beginning, rounded down to whole seconds. Other sources keep their original URL. Local files include their filename without an invented public link; missing times are reported explicitly. Citation copying uses only saved local data and makes no network or AI request.

If a saved video has no transcript yet, open **Transcript → Transcribe Video** to transcribe the local file with the Whisper model selected in Settings. You can cancel or retry the background task. The transcript stays with the existing History entry and becomes available to **Ask this Video** without generating a summary.

![PineFetch History details with source metadata, saved file information and text tabs](src/images/mockups/more_data.webp)

Open **AI Video Summary** to chat with a saved transcript or optionally generate a Quick Summary and Key Takeaways. See the [AI guide](docs/AI_VIDEO_SUMMARY.md) for Codex setup and storage details.

![PineFetch AI workspace with transcript chat and an independent summary panel](src/images/mockups/ai_summary.webp)

## Find text inside video frames

Run local OCR on a saved video to search recognized text and preview the frame where it appears. Copy all detected text, remove repeated results or delete individual frame text; [OCR details](docs/OCR.md) explain video requirements and controls.

![PineFetch OCR viewer with a video frame, recognized text and timestamp](src/images/mockups/ocr.webp)

## Find recurring keywords

Compare word counts across a video's saved transcript, OCR text and captions. Search terms, filter by source and see which words occur at least five times in total with [Keywords](docs/KEYWORDS.md).

![PineFetch Keywords comparing transcript, OCR and caption word counts](src/images/mockups/keywords.webp)

## Browse videos by creator

Open a creator from History to see that account's saved downloads and browse publicly accessible profile videos. Choose a public video to prepare another download; see the [account guide](docs/ACCOUNTS.md) for platform limits.

![PineFetch Account view with a creator's saved videos and public profile browsing](src/images/mockups/account.webp)

## Public Social Insights

Load available views, likes, comments and account metrics when you need them, then read the saved snapshot offline. Refreshes are manual and available metrics vary by platform, as described in the [Social Insights guide](docs/SOCIAL_INSIGHTS.md).

![PineFetch Social Insights with public video metrics and a manual refresh button](src/images/mockups/social_insights.webp)

## Send links from your browser

Connect [PineFetch Link Dump](https://github.com/oliverjessner/PineFetch-Link-Dump) to send supported video links from your browser to the download queue. Enable the connection in **Settings → Browser Import** and generate a connection secret to pair the extension.

![PineFetch Settings Browser Import with local server controls and extension connections](src/images/mockups/browser_import.webp)

## Who it is for

- Journalists and researchers collecting video sources and searchable text.
- Content creators saving their own videos, audio and transcripts.
- People reviewing on-screen text and recurring terms across saved media.

## Development

Use Node.js 26.11.1 from `.node-version` and Rust 1.94.0 from `rust-toolchain.toml`.
Install the platform prerequisites for Tauri, then run `npm ci` and
`npm run test:ui:install` to prepare the locked dependencies and browser engines.

| Command                        | Purpose                                                                   |
| ------------------------------ | ------------------------------------------------------------------------- |
| `npm run dev`                  | Start the desktop app in development mode.                                |
| `npm run build`                | Build and package the desktop app.                                        |
| `npm run cleanup`              | Remove generated files. [Preview and release safeguards](docs/CLEANUP.md) |
| `npm run cleanup -- --dry-run` | Preview removals and file sizes.                                          |
| `npm run cleanup -- --help`    | Show cleanup options.                                                     |
| `npm run check:versions`       | Check app versions across manifests and lockfiles without changing them.  |
| `npm run check:syntax`         | Check JavaScript syntax without changing source files.                    |
| `npm run check:static`         | Run version, syntax, lint and formatting checks.                          |
| `npm run test:unit`            | Run JavaScript unit and script regression tests.                          |
| `npm run test:rust`            | Run all Rust tests.                                                       |
| `npm run test:ui:install`      | Install Chromium, WebKit and their system dependencies for UI tests.      |
| `npm run test:ui`              | Run all deterministic browser behavior and layout tests.                  |
| `npm test`                     | Run JavaScript and Rust tests.                                            |
| `npm run check`                | Run static checks, JavaScript and Rust tests, and all UI tests.           |

The shared template commands include these maintenance tasks.

- `npm run lint` and `npm run format:check` check JavaScript and Rust. Use `npm run format` to apply formatting.
- `npm run sync:version`, `npm run sync:design-system` and `npm run sync:icons` synchronize project resources.
- `npm run screenshots:install` prepares the browser. `npm run screenshots:list` lists the files from the last capture without changing images.
- `npm run cleanup:dry-run` previews removals. `npm run clean` is an alias for `npm run cleanup`.
- `npm run test:publish` runs release regression tests. `npm run publish:dry-run` shows the local release plan without building or uploading.
- `npm run publish:resume` and `npm run publish:brew` only retry the Homebrew step for an existing GitHub release. Both can push to the tap.

Use `npm run --silent mcp` for stdio. The MCP server exposes only the version and aggregate statistics. Statistics require a native build or an installed app. Run `npm run cli -- --help` for native commands.

`npm run check:fast` retains the faster static, JavaScript and Rust unit-test gate;
`npm run test:integration` runs the Rust integration tier separately. The existing
individual browser-test commands remain available, including
`npm run test:ui:components` for the shared-component suite.

Checks do not synchronize app versions, regenerate marketing screenshots, build
installers or publish releases. Use `npm run sync:version` explicitly after changing
the app version and `npm run screenshots` to refresh marketing images. Native
build, Social browser, OCR and screenshot checks also remain separate CI steps.

## Changelog

See the [changelog](docs/changelog.md) for release notes and changes.

## License

MIT
