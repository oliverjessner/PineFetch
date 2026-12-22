# Data integrity

[Startup](../src-tauri/src/startup.rs) opens `pinefetch.sqlite` in the
`com.pinefetch.app` data directory before starting the desktop event loop.
Use temporary profiles for migration and recovery tests.

## Schema upgrades and backups

[Database initialization](../src-tauri/src/database.rs) reads SQLite
`PRAGMA user_version` and validates the expected layout. It refuses newer
schemas. Regular writes also check the version inside the transaction so an
older process cannot keep writing after another instance upgrades the profile.

For an upgrade, PineFetch acquires the writer lock and rechecks the version.
An existing file with tables requires a backup before migration. A separate
read-only connection uses SQLite's backup API to include committed WAL data.
The snapshot must pass `quick_check` and `foreign_key_check` before publication
beside the database as `pinefetch.sqlite.pre-schema-<version>-<uuid>.sqlite3`.

A backup failure stops the upgrade. A `.partial` file is incomplete. Preserve
the database, its WAL and any completed backups while investigating disk space,
permissions or lock contention. PineFetch leaves completed backups in place.

Ordered migrations commit together after layout and integrity checks. Schema 18
rebuilds History to support local media without URLs. Schema 19 adds
`history_text_timing`. When adding a migration, update the version, migration
steps and layout checks together. Test rollback and a successful retry.

## One-time JSON imports

Each import commits its data and marker in a separate transaction. Missing files
also receive a marker. The original JSON files remain on disk.

- The configuration directory's `config.json` contains a settings object.
  [Config import](../src-tauri/src/config.rs) records `app_config.legacy_config_json_migrated`.
- The data directory's `history.json` contains an array of entries.
  [History import](../src-tauri/src/history.rs) records `history_json` in
  `legacy_imports`. Empty or duplicate IDs and conflicts with an existing
  entry's URL abort the import and leave it eligible for retry.

## Completion and file ownership

[Completion](../src-tauri/src/completion.rs) tracks each job in `job_completions`
through `processing`, `output_ready` and `complete`. File checks and hashing happen
outside the final write transaction. The [completion store](../src-tauri/src/completion_store.rs)
commits the History entry, associated text and final receipt together.
If persistence fails, keep the output for review. Queue recovery uses completed
receipts to discard stale jobs and holds uncertain interrupted work for review.

An external local import references the original file. A managed import creates
a separate copy. Removing History entries clears their dependent records while
leaving media files and completion receipts in place.

## Regression tests

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml integrity_tests
cargo test --locked --manifest-path src-tauri/Cargo.toml persistence_failure_tests
cargo test --locked --manifest-path src-tauri/Cargo.toml queue_persistence_tests
```
