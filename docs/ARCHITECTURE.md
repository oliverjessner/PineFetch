# PineFetch architecture

PineFetch remains a Tauri desktop application with Vanilla JavaScript, a CLI and
a local Link Dump HTTP interface. The modules below separate existing rules from
their input/output boundaries; they do not introduce a service framework or a
second implementation of an application workflow.

## Backend responsibilities

All Rust modules live in `src-tauri/src`.

| Modules                                                                                             | Responsibility                                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`, `startup`, `state`                                                                          | Compose the app, resolve desktop data paths, wire legacy imports, register commands and install startup/shutdown hooks.                        |
| `models`                                                                                            | Shared serialized configuration, download, history and Link Dump models. `DownloadState` preserves the existing seven snake-case event values. |
| `config_rules`, `download_rules`, `history_rules`, `url_rules`, `video_urls`, `platform`, `presets` | Pure normalization, job preparation, timestamps, output names, metadata fallback, URL identity and platform/preset decisions.                  |
| `queue`, `queue_store`                                                                              | Queue transitions, atomic snapshots, profile ownership and recovery from completion receipts, without a Tauri handle.                          |
| `worker`                                                                                            | Coordinate job execution, cancellation, completion, worker lifecycle and existing notifications/events.                                        |
| `download`, `metadata`, `runtime`                                                                   | Execute downloads/transcription/cuts, fetch metadata and locate/probe yt-dlp, FFmpeg/ffprobe, Python/Whisper and Deno.                         |
| `yt_dlp`, `media_tools`                                                                             | Pure yt-dlp/FFmpeg/Whisper arguments and progress, filepath, caption, metadata and transcription parsing.                                      |
| `process`                                                                                           | Process groups, child registration, timeout/cancellation, output draining and structured process errors.                                       |
| `files`, `hashing`                                                                                  | Owned temporary files, no-clobber publication, flushing, local path validation, legacy JSON reads and hashing.                                 |
| `database`                                                                                          | Connection ownership, guarded writer transactions, schema compatibility, migrations and snapshots.                                             |
| `config`, `history`, `history_query`, `link_dump_store`, `completion_store`                         | SQL for each data area; completion writes related history/transcript/caption rows atomically.                                                  |
| `completion`                                                                                        | Validate and flush produced files, prepare history metadata, then invoke the completion transaction.                                           |
| `commands`, `cli`, `browser_import`, `events`                                                       | Tauri commands, CLI transport, Link Dump HTTP/server integration and the desktop event adapter.                                                |

Imports name the owning module explicitly. Production modules do not import the
root namespace through `use super::*`. Shared models and rules do not depend on
Tauri, SQLite, global application state or running external programs.

`AppState` contains `ConfigState`, one shared `Database`, `QueueState`,
`ProcessState`, OCR state and Link Dump server state. Database operations take
the database; configuration operations take the configuration component; process
helpers take process state. They cannot implicitly access unrelated subsystems.
The configuration cache shares the same connection through `Arc`; no additional
connection is opened per operation. Queue/process components retain the existing
separate locks and lock order rather than replacing them with a single large lock.

## Dependency direction

Interfaces call application orchestration and narrowly scoped components.
Orchestration uses pure rules and concrete infrastructure modules. SQLite stores
use neutral models/rules and `database`; they do not know about commands, CLI,
events or workers. `events` depends on models and queue snapshots, so emitting a
download event does not require importing the worker. Pure rules never call back
into an interface.

Some concrete orchestration still uses Tauri: `worker` and `download` publish
desktop events, `browser_import` bridges its HTTP server to the running app, and
`runtime` resolves bundled resources through an `AppHandle`. Their decisions,
parsers and queue mutations are extracted where independent tests benefit. There
is no trait for each function or theoretical layer enforced through extra folders.

## A download from input to completion

1. A Tauri command, CLI request or Link Dump handler creates a `DownloadRequest`
   and enters the shared worker/application path. CLI and Link Dump use
   `download_rules::request_from_preset`; GUI uses the same preset definitions
   returned by `get_download_presets`. Interface-specific input handling,
   HTTP authentication and CLI syntax remain at their existing boundaries.
2. Job construction uses `url_rules::validate_download_url`, resolves the output directory and copies
   only the four required configuration options while holding the config lock.
   `prepare_download_job` receives those options, a directory and an ID explicitly.
3. Queue insertion updates the FIFO and publishes the existing queue snapshot.
   Auto-start starts the existing worker; paused queues keep waiting jobs ordered.
4. The worker takes the next job. Runtime resolution locates concrete executables;
   `yt_dlp::build_download_args` produces separate arguments for `Command`, and the
   runner registers/reads the child. Parsers produce models before the event
   adapter publishes progress, logs or state.
5. Existing download, cut, caption and transcription processing produces files.
   Completion validates and flushes output and reads/hash-checks required content
   outside SQLite writer transactions. `completion_store` commits the receipt,
   history and related transcript/caption rows in the existing single transaction.
6. The queue's finalization function gives cancellation precedence and invokes an
   injected completion callback only for success. A persistence failure changes
   the event to `error` and retains its output path. The worker emits the final
   event and records a success only after required persistence succeeds.

Finalization retains the existing current-job/cancellation lock scope across the
completion callback so cancellation cannot race the success decision. The queue
function does not emit UI events or itself require a database.

## Queue and process lifecycle

`QueueState` owns pending jobs, auto-start/pause flags, interrupted jobs, worker
lifecycle and the active normalized video key under one state mutex.
`queue_store` saves a versioned JSON snapshot in schema 12's `queue_state` row.
It includes complete job options and FIFO order; a revision check prevents stale
writers from replacing saved work. Mutation commits precede in-memory publication
and acknowledgement. Snapshots are limited to 16 MiB; unsupported/corrupt snapshots
are refused without reinitialization.

An [operating-system file lock](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock)
held for the profile's lifetime prevents two application instances from claiming
the same work. It is released automatically after process exit. Startup reconciles
the active snapshot and pending jobs against completion receipts. Complete
receipts are omitted, even if History was subsequently removed; uncertain jobs
become interrupted entries with their known output paths and never run
automatically. Explicit Queue again atomically replaces an interrupted entry
with a fresh job identity and the same options. Normal waiting jobs follow the
saved Auto-start/Pause mode. Shutdown uses a separate transient stop flag so
it cannot replace the user's saved Pause choice.

`ProcessState` owns the current job/child, utility
children, cancellation request and shutdown flag. Pause prevents taking the next
job; resume allows it. Removing a waiting job preserves the order of all others.
Active cancellation is coordinated by the worker and terminates the existing
process group. Shutdown pauses the queue and stops registered processes.

`ProcessError` distinguishes spawn, wait, state, timeout, output-drain and missing
output failures. Its display/conversion preserves the current interface messages.
Argument builders and output parsers require neither installed runtimes nor a
desktop. Process regression tests use local synthetic child processes.

Downloads and Whisper share `process::run_command_streaming`. It dispatches
stdout/stderr lines to their existing parsers without capture mutexes or reader
threads, limits each line to 8 MiB and bounds pipe draining after process exit.
The active child remains registered through draining and cleanup. On Unix, its
exit is observed without reaping until cleanup can safely address descendants
in the original process group; malformed output is a controlled process error.

Whisper uses a complete checksum-pinned standalone CPython distribution, with
hash-pinned binary packages. Preparation checks native dependency closure and
PCM decoding before and after atomic publication. Python runs with isolated
search paths; macOS transcription jobs check the dependencies' macOS 14 minimum
before downloading media. Packaging and real moved-runtime acceptance are
described in [WHISPER_RUNTIME.md](WHISPER_RUNTIME.md).

## Where to change a shared rule

| Rule                                                   | Canonical location and consumers                                                                                                                                                        |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP(S) syntax and rejection of raw control characters | `url_rules::validate_download_url`: job construction, GUI metadata requests and CLI input. Interface error text remains at its boundary.                                                |
| Host normalization and domain boundaries               | `url_rules`; `platform::Platform` owns recognized domains, aliases, caption support and TikTok format sorting. Detection still returns the existing string values.                      |
| Content import URL and identity                        | `video_urls::normalize_video_url`: Link Dump and queue deduplication. It parses once and dispatches to the platform-specific content rules.                                             |
| Preset properties and default key                      | `presets::DOWNLOAD_PRESETS`; frontend labels stay in `main.js`, which loads the backend definitions. CLI aliases are CLI syntax, not a second preset definition.                        |
| Preset-based request fields                            | `download_rules::request_from_preset`: CLI and Link Dump. Link Dump adds its known thumbnail; GUI retains explicit output-directory and metadata inputs.                                |
| Job options, timestamps and filenames                  | `download_rules::prepare_download_job` and existing timestamp/template helpers: the shared worker path uses the config snapshot and supplies the job ID.                                |
| yt-dlp arguments                                       | `yt_dlp::build_download_args`, `build_filename_probe_args` and `build_info_args`; private helpers share Deno, audio extraction and platform sorting flags without changing their order. |
| FFmpeg/Whisper arguments and Whisper stdout            | `media_tools`; builders and `parse_transcription_line` require no process or desktop. Native Whisper input paths retain their `OsStr` representation.                                   |
| Progress, output paths, captions and metadata          | Existing pure parsers in `yt_dlp`; process runners emit events only after parsing.                                                                                                      |
| History row interpretation                             | `history::map_history_entry`: list/search and detail queries use the same column mapping and normalization, with no additional queries.                                                 |
| Frontend display formatting                            | `src/formatters.js`: duration, file size, history source, upload date and local date/time formatting. Views retain their input-specific date parsing and fallbacks.                     |

The shared URL contract is in `test/fixtures/url-contracts.json`. Rust tests in
`reuse_tests.rs` and Node tests in `url-contracts.test.mjs` load that same file.
It covers validation, platform hosts/aliases, timestamps and content import
normalization. Import cases contain separate backend and frontend expectations
because TXT import and Link Dump intentionally have different URL policies.
CLI tests compare jobs produced from GUI preset DTOs, CLI requests and Link Dump
requests across all six presets and both timestamp-setting states, including
the shared configuration defaults and the retained Link Dump thumbnail.

The fixtures exposed existing differences: GUI metadata/job validation checked
only a URL prefix, frontend validation accepted raw control characters, frontend
platform detection accepted arbitrary subdomains of short-link aliases, and
JavaScript numeric parsing accepted hexadecimal/binary timestamps that Rust
rejected. Regression tests now enforce the backend HTTP(S)/control-character,
alias and decimal timestamp rules at the corresponding entry points.

## Deliberate differences and extraction limits

- GUI accepts existing explicit format/metadata/output settings. CLI defaults to
  `best` and uses its command aliases; Link Dump uses the saved preset. These
  input semantics are preserved while preset fields and job preparation are shared.
- GUI TXT import supports its existing three-platform subset and preserves
  YouTube timestamps in both URLs and deduplication keys. Link Dump supports its
  existing six-platform subset and canonicalizes content identity without those
  timestamps. Content URL allowlists remain narrower than platform display detection.
- History source naming handles arbitrary sites and additional short-domain
  labels; it is not a supported-platform detector. Its rules remain separate.
- Relative history dates, epoch-millisecond dates, upload timestamps and SQLite
  date strings have different units, validity checks and fallbacks. Only their
  identical local date/time presentation is shared.
- FFmpeg cutting and transcription audio preparation require different flags;
  their named builders stay separate. Missing tool-pair and missing path errors
  retain their operation-specific context. Metadata aliases and caption composition
  retain their existing missing/null-field and platform-specific behavior.
- Queue removal by ID, CLI removal by position, active cancellation and Link Dump
  deduplication have different semantics. Their existing core operations and lock
  scopes remain intact. Clipboard best-effort reads and explicit copy actions
  keep their different error handling and lifecycles.
- Config has one existing row mapper. Link Dump secret creation presents an
  initial active connection, while listing derives revocation/deletion status;
  these lifecycle-specific views are not forced into one generic mapper.

The API client, queue core, owned-file handling, config/history normalizers,
process runner and secure secret generation were already shared and are reused.
These extractions add no general plugin layer. Local OCR separately adds its
migration, native helper, commands and neutral DTOs in `models`. Pure URL/timestamp
helpers and yt-dlp argument builders/parsers could be
candidates for later use by another application, but no external library is
extracted in this work. Their current contracts remain internal to PineFetch.

## Persistence boundary

Repositories are concrete modules, not traits. They use one mutex-protected
connection and `database::write_transaction`. Config updates retain their
transactional re-read and update the cache after commit. Startup resolves legacy
paths and passes them to the import functions; stores do not need an `AppHandle`.
Database initialization and legacy imports finish before the native event loop
starts. `main` handles persistence errors with a diagnostic and exit code 1;
Tauri's setup hook only installs the initialized state and starts services.

Schema changes use explicit ordered migrations. Legacy JSON formats, completion
receipts, backup policy and file ownership rules remain in place. See [DATA-INTEGRITY.md](DATA-INTEGRITY.md)
for those guarantees and their temporary-database/fault-injection regressions.

Schema 13 replaces the old completion/account lookup indexes with three ordered
indexes: global time/creation/ID, source plus that order, and exact creator within
source plus that order. Expression, collation and direction definitions are
validated on reopening. Migration uses the existing backup and transaction rules.

`history_query` builds only the selected filter predicates and binds every value.
History and Account share opaque cursors with the raw signed SQLite ordering keys,
filter signature and initial result count. Follow-up pages use three disjoint,
individually limited index ranges; the merge contains at most three pages before
metadata/OCR enrichment. This avoids full sorts and expression-led tuple scans,
including large groups with equal timestamps. A read transaction keeps the first
count and page consistent. Lookahead determines whether more rows exist; the
initial count is retained until refresh. Newer inserts and deleted boundary rows
do not shift the remaining positions. Existing offset requests remain supported.
Contains searches retain literal LIKE semantics and may still scan matching
ranges; this is not an FTS migration or a frozen archive snapshot. History,
statistics and Account read commands use the blocking executor rather than the
UI thread. Platform statistics aggregate saved sources in SQL and parse URLs only
for legacy blank-source groups. See [HISTORY_PERFORMANCE.md](HISTORY_PERFORMANCE.md)
for reproducible synthetic measurements and test boundaries.

Schema 12 adds the queue snapshot with the existing mandatory migration backup,
layout validation and rollback. It does not change saved History or completion
receipts. The native queue snapshot includes pending, active and interrupted
entries, so a reloaded frontend can recover states missed before event listeners
were registered. Late snapshots preserve newer active and terminal states.

Schema 11 adds nullable `transcriptions.media_path` and
`media_path_known` (default 0). Completion validates and flushes the actual
retained video outside the writer lock, then stores its canonical path with the
transcript in the existing completion transaction. A known source with a NULL
path explicitly means no retained video; it must not fall back to nearby files.
Legacy rows remain unknown and keep the exact-stem, single-candidate lookup.
Migration does not inspect external files or guess missing references.
History playback and OCR both resolve the source through `ocr_store::saved_path`;
a missing explicit source remains unavailable even if a similarly named file
exists. The TXT output stays separate, so unique export suffixes or a removed TXT
do not change the retained-video reference.

The published SHA-256 indexes on History and Captions are intentionally retained
in 2.7.0. Current application queries resolve entry identities rather than hashes,
but removing these schema-validated objects requires a versioned migration and
its mandatory backup. This cleanup preserves the storage contract and efficient
hash-based database inspection. Isolated SQL comparisons show real write and
space costs; they do not establish a download-workflow bottleneck that warrants
changing the hash-index schema in this release.

Local OCR uses `ocr` for background orchestration and an independent process
registry, `ocr_rules` for frame-local reading order/media/protocol validation and
`ocr_store` for guarded SQL. `history-ocr-jobs.js` owns app-wide events and job
state independently of navigation. `history-details-view.js` uses a full-container
workspace with Overview (including saved descriptions), Transcript, Subtitles, OCR Text,
Social Insights and Keywords tabs. `history-text.js` owns timestamp parsing and literal
search matching; `history-text-view.js` provides safe highlighting, entries, keyboard
selection and full-text copy. OCR retains its native paging, export and revision guards.
`history-media-view.js` provides the shared local player, timestamp seeking and playback
selection for Transcript, Subtitles and OCR from the saved video on disk, with an OCR
frame fallback. All three use the same reader workspace and player controls.
Subtitles retain their original displayed/copied timestamps; the reader subtracts
`source_start_seconds` when seeking into a cut video and adds it for playback
highlighting. Changing subtitle tracks preserves the video and playback position.
Playback never
loads a remote embed. If native decoding fails or stalls for 12 seconds, it requests
`get_history_media` with `compatible: true`. `history_media` uses the existing FFmpeg
runtime and utility process registry to prepare an H.264/AAC MP4 (at most 1280×720,
YUV 4:2:0, faststart) in the app cache's `history-media` directory. Preparation runs
off the UI thread with a 30-minute limit and is serialized across all three readers.
The source file is never replaced. Cache keys include the canonical source path and
its filesystem fingerprint; changed sources invalidate the cache. Only completed
outputs are published. The saved path and fingerprint are rechecked before access
is granted. The player keeps pending timestamp selections during preparation and
ignores replies after navigation; preparation may finish for later cache reuse.
`get_history_media` resolves the source by History ID and grants only the canonical
source or derivative file in an initially empty Tauri asset scope. It accepts no file
path from the frontend. `history-ocr-view.js` loads results lazily through the API client. History's cached
list and scroll position survive detail navigation. Compact OCR summaries travel
with each History page using a LEFT JOIN, without result text or per-entry queries.
`ocr_preview` verifies saved-source identity and extracts requested frames with
FFmpeg through the app's utility registry, independently of OCR cancellation.
Stable frame IDs and persisted result revisions guard preview selection and
atomic deletion of a frame's complete OCR text. Additive schema 4 migrates all
stored legacy observation times into `history_ocr_frames`; the parent OCR row
retains result/attempt metadata and unstructured legacy text. SQLite pages and
filters frame results, while a separate export reads every frame chronologically.
The frame model, migration and compiled Vision resource are documented
in [OCR.md](OCR.md); no general job framework is introduced.

## Frontend boundary

`oli-designsystem` 1.1.0 supplies the shared visual foundations and components through
its public `oj-*` classes, local fonts/icons and ESM behavior helpers. PineFetch
owns application layout and domain-specific `pinefetch-*` classes. The complete
locked package distribution and its license notices are copied to
`src/vendor/oli-designsystem/` by `scripts/sync-design-system.mjs`; those generated files are
ignored and imported by their local URLs because Tauri embeds `src/` directly.
The development/build/install hooks keep static browser and packaged desktop
assets in sync. Run `npm run sync:design-system` to repair the generated tree or
`npm run update:designsystem` to reinstall the exact release and sync it.

The persistent `.oj-sidebar` sits beside the workspace. The single `initOJ()` call
owns its toggle, keyboard behavior, tooltips and `pinefetch.sidebar.collapsed`
preference. First launch starts expanded. On entering a narrow window the app
uses `setSidebarCollapsed` to keep controls accessible. The logo opens History.
The same route handlers serve the four links and native menu requests.

`src/tauri-client.js` owns command/event names and the Tauri global bridge. Views
receive its named methods, and contract tests inject a fake bridge. Methods retain
argument objects, results, errors and event unsubscribe callbacks. ESLint prevents
direct `__TAURI__` property access in other owned frontend modules.

`src/app-state.js` owns the central state factory and pure job/queue status rules,
including terminal removal and suppression of late events. DOM references and
render scheduling remain in `src/main.js`. Settings, History, its detail workspace
and browser-import views receive the API client. History navigation state is
separate from OCR job state. `url-utils.js` remains independent of the DOM.

Views still manage presentation state and asynchronous UI requests. Settings save
coordination and the main download form are intentionally not rewritten into a
state framework. A future extraction can move another independently testable rule
or introduce event/resource callbacks if a second execution host needs them.

Settings use the existing OJ tab implementation for the vertical category sidebar,
including roving keyboard focus and one active panel. At compact widths, the same
controls become a two-column navigation grid with horizontal key handling; the
selected category survives view switches in the current window. The workspace
starts at the left panel padding; switches precede their labels and fields/actions
align to the left instead of the end of their rows. Downloads contain
ID/Magic import, timestamp cuts, transcription quality and queue notifications.
Files & Metadata contain caption TXT, creator subtitle and thumbnail exports.
Browser owns the unchanged cookie-access check/patch flow. Browser Import contains
the existing server, extension and connection controls. Its overview loads lazily
through the same cached import controller, with failure retry and in-flight read
deduplication. Category switches retain draft fields and one-time generated
secrets. The former top-level `linkDump` navigation request remains a supported
Dock/startup alias that opens Settings and selects Browser Import. Diagnostics retains
the yt-dlp path, installed/latest versions and the log. The download composer's
folder, preset and keep-video controls keep their existing locations and bindings.

Settings still use the serialized patch queue, revisions and persisted-value
restoration after save failures. Only a confirmed successful save schedules the
four-second feedback timeout; subsequent saves cancel old timeouts, and failures
remain visible. Restoring a saved browser does not trigger a cookie check or show
Connected. That display requires this session's successful access check and saved
selection. The check is still a public-video simulation and does not prove a
YouTube login; the Browser panel says so explicitly. Detailed profile, permission
and Keychain help remains available in Troubleshooting. No configuration keys,
storage formats, schema or download behavior change for this UI refactor.

Caption and reader copy actions share `history-text-view.js` feedback and stale
request guards while retaining their own messages. Account pages seed the shared
Social Insights view from the snapshot already returned with saved downloads;
initial display does not issue a second account read. Explicit refresh and retry
retain their existing asynchronous guards and persistence behavior.

## Working rule and checks

New business logic should live outside `main.rs`, Tauri commands and DOM event
handlers when a separate function/component can be meaningfully tested without
their infrastructure. Prefer explicit parameters and a module or callback over a
new trait/container. Keep command names, serialized values and lock/transaction
semantics stable when moving code.

`codex` owns CLI discovery, authentication diagnostics, restricted process
execution, transcript chunking and structured result validation. `video_ai`
coordinates independent summary/chat request lifetimes using existing
`ProcessState` controls. `video_ai_store` owns schema 17 and guarded revision-aware
storage. Each table references History directly; chat never depends on a summary.
`history-ai-view.js` keeps separate request/error states and ignores responses
after video navigation. `codex-diagnostics.js` shares setup rendering between
Settings and the detail tab. See [AI_VIDEO_SUMMARY.md](AI_VIDEO_SUMMARY.md).

Run `npm run check`, `npm test` and `npm run build:check`; their details and build
limitations are in [DEVELOPMENT.md](DEVELOPMENT.md). Existing regression tests are
retained. `architecture_tests.rs` adds isolated job/argument/parser/queue/state/error
tests; Node tests cover the API contract and DOM-free state transitions. Tests use
synthetic inputs and temporary/in-memory stores, never personal databases or live
platform downloads. These gates compile/link the macOS application; they do not
replace a packaged-app, GUI or bundled-runtime smoke test.

Schema 14 adds platform-scoped creator IDs and a matching order index on History,
plus `creator_account_insights` for stable-ID or individual-entry snapshots.
Completion stores the ID in the same transaction as the History entry. Creator
navigation passes a History identity instead of deriving membership from its
label. Legacy rows stay isolated until an explicit metadata request can verify an
ID; old name-keyed snapshots are preserved without speculative backfill. See
[CREATOR_IDENTITIES.md](CREATOR_IDENTITIES.md).

Keyword counting and evidence use the same Unicode tokenizer over one bounded
owned text snapshot. Subtitle counts retain their language; occurrence pages
contain original UTF-16 positions, available cue/frame times and a source revision.
The source command is History-scoped and checks the revision before returning
stored text; it accepts no filesystem paths. Counting, hashing and token scanning
run after the shared database lock is released, on the existing analysis gate.
Text readers render 200 entries per page; copying retains complete original text.
Captured processes share a 128 MiB stdout/stderr budget enforced during reading.

Schema 15 adds `tags` and `history_entry_tags`. The `tags` module owns validation,
transactional storage, batched memberships and derived creator queries. History
filter signatures include the optional tag; sparse and dense memberships reuse
the existing cursor reader with different indexed access paths. Definitions used
by pickers do not calculate archive-wide counts. Main navigation's `activeView`
separates Download, History, Tags and Settings. `tags-view.js` mounts a full-width
Tags workspace with its own overview/detail state; the archive controller reuses
existing item/account views and list cards, retaining the originating tag for Back
navigation. Unchanged cached pages, searches and scroll positions survive main
section switches. `history-filters.js` owns only the non-modal secondary-filter
surface; values and query cursors remain in the existing History state. `tag-ui.js`
shares chip/color rendering. `quick-tags.js` owns the anchored non-modal selector
and inline creation, using the native popover top layer within an existing parent
dialog when needed. `tags.js` retains the standalone full editor, guards against
nested modals and serializes conflicting assignments. Quick creation captures the
History ID and keeps a created definition available for assignment retry after a
partial failure; stale replies cannot update another video's popover.
Video Details keeps its tag row in Overview, below both metadata and saved
caption/description columns. An OJ divider separates it from the content; the
header contains only title, platform and thumbnail. The row renders three cached
chips, or one at narrow widths, and uses the same quick popover in assigned-only
mode for overflow. Controls remain stable during refreshes; overflow can reanchor
to Add Tag if its trigger disappears. Tab changes close the popover and hide the
row without rereading tags. Navigation clears the old tags before loading another
entry, and reads/mutations retain their captured entry IDs.
History cards keep the open-content action and tag controls in one text column,
with a separate thumbnail/remove action group. They reuse OJ `oj-panel-compact`,
`oj-caption`, `oj-tag`, `oj-status-dot`, `oj-truncate` and existing danger buttons.
Layout gaps come from `--oj-space-1`, `--oj-space-2` and `--oj-space-3`; chip
typography, radii, surfaces and interactive/focus states stay with the library.
OJ 0.2.1 has no thumbnail size token: the existing preview width is composed from
four `--oj-space-8` units, reduced to two at the existing narrow-window breakpoint.
This preserves the media aspect ratio without a local size/spacing scale. The
per-tag `--tag-color` remains stored user data, independent of design-system UI
colors. Long metadata values truncate within their column and retain tooltips.
See [TAGS.md](TAGS.md) for persistence, deletion and identity semantics.
