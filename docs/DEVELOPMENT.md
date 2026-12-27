# Developing PineFetch

## Set up a macOS checkout

Use a Git checkout and run commands from the repository root. Native CI runs
on Apple silicon. Install the Xcode Command Line Tools for the macOS SDK,
Clang and Swift. The [Tauri build script](../src-tauri/build.rs) builds the
Apple Vision helper for [OCR](OCR.md).

Use Node.js 26.11.1 as pinned in [.node-version](../.node-version). With rustup,
[rust-toolchain.toml](../rust-toolchain.toml) selects Rust 1.94.0, Clippy and
rustfmt. Install the locked JavaScript dependencies and check the setup.

```sh
npm ci
npm run check:versions
npm run check:docs
```

The postinstall hook copies the design system and i18next into the ignored
`src/vendor` directory. Run `npm run sync:design-system` after installing with
`--ignore-scripts`. Make changes in source files or dependencies, as the next
sync overwrites generated assets.

## Run the app

- `npm run dev:web` starts the frontend at <http://127.0.0.1:1420>. Use this for
  layout work. Native commands require the desktop app.
- `npm run dev` syncs the Tauri version and starts the desktop app with its own
  dev server. Stop any web preview on that port first. The Tauri dev hook
  prepares the Social Insights runtime, which can download Node and Chromium
  on the first run.

For real downloads, make sure PineFetch can find yt-dlp. Native media and OCR
tests also need ffmpeg and ffprobe. For local transcription, follow the
[Whisper runtime guide](WHISPER_RUNTIME.md). See the [architecture overview](ARCHITECTURE.md)
for the boundary between the frontend and Rust commands.

## Check a change

| Command                | Coverage                                                                 |
| ---------------------- | ------------------------------------------------------------------------ |
| `npm run check:docs`   | Local links and images in tracked Markdown files                         |
| `npm run check:js`     | Version consistency, JavaScript syntax, ESLint and Prettier without Rust |
| `npm run test:unit`    | All JavaScript unit tests in `test/**/*.test.mjs`                        |
| `npm run check:static` | Version consistency, documentation links, syntax, linting and formatting |
| `npm run check:fast`   | Static checks, JavaScript tests and the fast Rust suite                  |
| `npm test`             | JavaScript tests and the full Rust suite                                 |
| `npm run check`        | Static checks, `npm test` and the browser UI suite                       |

Run `npm run test:ui:install` before the first UI run to install Chromium and
WebKit. Use `npm run test:ui` to rerun just the UI suite.

The [documentation check](../scripts/check-docs.mjs) works offline. It reads
Markdown links, reference links and HTML `href` and `src` attributes. Stage
new files with `git add` so Git knows about them. Paths must match the exact
capitalization in Git, even on macOS. A link such as `guide.md#usage` checks
the file only. The check skips external URLs, heading anchors and code examples.

The [quality workflow](../.github/workflows/quality.yml) checks documentation
links and images on Ubuntu before running the JavaScript checks and unit tests.
The Ubuntu jobs run independently of the macOS jobs. To reproduce the first job in a clean
checkout, run

```sh
npm ci --ignore-scripts
npm run check:docs
npm run check:js
npm run sync:design-system
npm run test:unit
```

The explicit sync prepares the frontend assets, including i18next for the
translation tests, because the install skips the postinstall hook.

A second Ubuntu job runs after the JavaScript checks. It runs `npm ci` in a fresh
checkout, installs Chromium and WebKit with `npm run test:ui:install`, then runs
`npm run test:ui` and the [offline screenshot capture](SCREENSHOTS.md) with
`npm run screenshots`.

If either command fails, download `browser-evidence-<attempt>` from the GitHub
Actions run within seven days. It contains `diagnostics.txt` and PNGs of any
available local test pages. A browser startup failure can leave only diagnostics.
Set `BROWSER_EVIDENCE_DIR` to a directory to capture failure screenshots locally.

Only Ubuntu runs `check:docs` and `check:js`. The macOS quality job runs
`format:check:rust` and `lint:rust`, then `test:fast` for the same JavaScript
unit tests as Ubuntu and the fast Rust suite. It finishes with `test:integration`.

The parallel macOS build job checks the release build, the bundled Social
Insights browser and native OCR. For changes to storage, also review
[data integrity](DATA-INTEGRITY.md) and
[History performance](HISTORY_PERFORMANCE.md).

## Build and version the app

`npm run build:check` prepares frontend assets and the social runtime, then
compiles the locked Rust release build with `custom-protocol` to embed the
frontend. It stops before packaging. Use `npm run build` for a macOS bundle
with the Whisper, ffmpeg and Deno preparation steps. Test the packaged app
separately when changing bundled runtimes.

For a version change, update the package version and lockfile, run
`npm run sync:version`, then `npm run check:versions`. Update the
[changelog](changelog.md) and inspect the resulting diff before committing.
