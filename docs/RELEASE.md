# PineFetch release guide

Run commands from the repository root on an Apple Silicon Mac. Follow the [development guide](DEVELOPMENT.md) for the Xcode tools, [Node.js](../.node-version) and [Rust](../rust-toolchain.toml) versions. For publication, use Git and an authenticated GitHub CLI with write access to PineFetch and the Homebrew tap.

## Version and changelog

Set a stable `X.Y.Z` in [package.json](../package.json). Start the [changelog](changelog.md) with an exact `# X.Y.Z` heading followed by release notes. The publisher uses that section up to the next top-level heading. A missing match can publish the entire changelog.

```sh
npm run sync:version
npm run check:versions
git diff
```

[Version sync](../scripts/sync-tauri-version.mjs) updates both npm lockfile version fields, the Tauri configuration and the PineFetch entries in `Cargo.toml` and `Cargo.lock`. Review the changes before committing.

## Checks and dry run

```sh
npm ci
npm run publish:dry-run
npm run test:publish
```

Then run the full checks on macOS.

```sh
npm run test:ui:install
npm run check
npm run build:check
```

The full check includes static checks, Node and Rust tests, Chromium and WebKit. `test:publish` covers publication gates, cleanup and the command contract. The build check prepares frontend and Social Insights assets and compiles the locked release binary without packaging it.

The [local preview](../scripts/release-tools.mjs) checks versions and the first changelog entry, then prints the repository, tag, DMG name and cask. It skips building, GitHub, tap updates and cleanup.

## Build and DMG

Make `ffmpeg`, `ffprobe` and `deno` available on `PATH` or set `PINEFETCH_FFMPEG_BIN`, `PINEFETCH_FFPROBE_BIN` and `PINEFETCH_DENO_BIN`. Allow time and network access for the bundled [Whisper runtime](WHISPER_RUNTIME.md) and Social Insights dependencies.

Copy previous bundles you need outside `src-tauri/target/release/bundle/` before publishing. The [publisher](../scripts/publish.sh) removes that directory and runs `npm run build -- --bundles app`. It signs `macos/PineFetch.app` with an ad hoc signature, verifies it and creates `dmg/PineFetch_X.Y.Z_aarch64_adhoc.dmg` with `hdiutil`. Both paths are relative to the bundle directory.

## GitHub release and Homebrew

Check the current branch and its `origin` in `oliverjessner/PineFetch`. Use a clean checkout of `oliverjessner/homebrew-tap` at `../homebrew-tap` or set `HOMEBREW_TAP_DIR`. Its current branch must match the corresponding branch on `origin`.

**Review both checkouts before publishing.** The publisher can commit pending edits to the tap's cask and README. In PineFetch it stages **all** changes with `git add -A` and commits them on the current branch.

Run this command only for a live release.

```sh
npm run publish
```

1. The script synchronizes versions, runs `check` and `build:check`, checks for an existing local tag or GitHub release, then prepares the release commit and builds the DMG.
2. It verifies the source stayed clean, pushes the built commit, checks the remote branch and creates `vX.Y.Z` on GitHub with the DMG attached. It verifies the tag against the built commit before continuing.
3. The [tap updater](../scripts/update-homebrew-tap.mjs) writes `Casks/pinefetch.rb` with the local DMG's SHA-256 and updates the tap README as needed. The publisher runs `brew style` when available, commits changes and pushes the tap.

## Recovery and cleanup

- **Build or upload failure.** Inspect the retained files, remote branch, tag and release assets before retrying. Resolve a wrong tag or incomplete upload before updating Homebrew.
- **Only Homebrew remains.** Use `npm run publish:resume` or `npm run publish:brew` with a clean tap on `main`. Both download the published stable DMG, compare its SHA-256 to GitHub's digest, require `brew style` and can push a verified cask-only commit. Check README changes separately.
- **Cleanup failure.** After a successful release and tap push, the publisher runs [cleanup](CLEANUP.md). Preview remaining files with `npm run cleanup:dry-run` and retry only `npm run cleanup`. Current and unverified DMGs stay in place.
