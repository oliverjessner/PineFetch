# Cleanup after publishing

Preview generated files and their file-content sizes without changing anything:

```sh
npm run cleanup -- --dry-run
```

Remove the listed generated files:

```sh
npm run cleanup
```

Run `npm run cleanup -- --help` to list the options.

A successful `npm run publish` runs the same cleanup after the GitHub release has been created and the Homebrew tap changes have been pushed. A failed publish skips cleanup and leaves the remaining build files available for diagnosis. If publishing succeeds but cleanup fails, the error identifies the local cleanup failure separately. Resolve that issue and run `npm run cleanup`; publishing again is unnecessary.

## Removed files

Cleanup uses an explicit allowlist inside the PineFetch checkout:

| Path                                                        | Contents                                                             |
| ----------------------------------------------------------- | -------------------------------------------------------------------- |
| `src-tauri/target`                                          | Cargo build outputs outside Tauri `bundle` directories               |
| `src-tauri/gen/schemas`                                     | Generated Tauri schemas                                              |
| `coverage`                                                  | Generated coverage reports                                           |
| `src-tauri/resources/whisper-runtime.previous`              | A previous generated Whisper runtime                                 |
| `src-tauri/resources/social-runtime.previous`               | A previous generated social runtime                                  |
| `src-tauri/resources/ffmpeg-runtime.previous`               | A previous generated FFmpeg runtime                                  |
| `src-tauri/resources/ffmpeg-runtime.staging`                | An unpublished generated FFmpeg runtime                              |
| `src-tauri/resources/deno-runtime.previous`                 | A previous generated Deno runtime                                    |
| `src-tauri/resources/deno-runtime.staging`                  | An unpublished generated Deno runtime                                |
| Generated children of `src-tauri/resources/whisper-runtime` | Prepared standalone Python and Whisper files                         |
| Generated children of `src-tauri/resources/ffmpeg-runtime`  | Prepared FFmpeg executables and libraries                            |
| Generated children of `src-tauri/resources/deno-runtime`    | The prepared Deno executable                                         |
| Generated children of `src-tauri/resources/ocr-runtime`     | The compiled OCR helper                                              |
| Generated children of `src-tauri/resources/social-runtime`  | Prepared Node, Fetchary, production dependencies, and Chromium files |

Runtime directories retain their source-controlled `.keep` and `PLACEHOLDER` files.

Cleanup retains native and cross-compiled Tauri `bundle` directories, including apps, current and newer DMGs and unpublished builds. Only older `bundle/dmg/PineFetch_X.Y.Z_aarch64_adhoc.dmg` files are eligible. Their SHA-256 must match the uploaded asset for the published stable GitHub tag `vX.Y.Z`. Missing `gh`, network failures, drafts, prereleases and mismatched or missing digests keep the file. The preview performs the same read-only verification. Cleanup never modifies a GitHub release.

The next build recreates missing outputs and runtimes. It can take longer and may download runtime files again.

## Preserved files and checks

Source directories, `docs/licenses`, icons, vendored source code, and `node_modules` are outside the allowlist. Databases, backups, manually saved screenshots, and other artifacts outside the listed output paths remain untouched. Treat the listed output directories as disposable. Cleanup does not scan global Cargo, npm, Homebrew, or system caches, or installed PineFetch app data.

Before removing any files, the script verifies the PineFetch package identity and Git checkout root, checks every destination, and refuses tracked files or symlinks at cleanup targets or their parents. Symlinks inside a removable generated directory are removed as links without following their destinations.

Publish and manual cleanup share `.pinefetch-publish.lock`. Runtime preparation and cleanup additionally hold `.pinefetch-runtime.lock` for their complete resource operation, including the Node, shell, Windows and OCR preparers. Existing, incomplete or stale locks are never removed automatically; check that their owner and children have finished before resolving a leftover lock. Whisper retains its separate `src-tauri/resources/.whisper-runtime.lock` for recovery and compatibility with earlier preparation scripts.

The dry run uses the same checks and briefly acquires the resource lock for a consistent plan. It releases that lock afterward and changes no build or runtime files.
