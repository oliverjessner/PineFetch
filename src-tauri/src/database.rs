use crate::history_rules::source_from_url;
use rusqlite::backup::Backup;
use rusqlite::backup::StepResult;
use rusqlite::params;
use rusqlite::Connection;
use rusqlite::OpenFlags;
use rusqlite::OptionalExtension;
use rusqlite::Transaction;
use rusqlite::TransactionBehavior;
use std::collections::BTreeMap;
use std::collections::HashSet;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;
use std::time::Instant;
use uuid::Uuid;

pub(super) const SCHEMA_VERSION: i64 = 19;

// Rebuild only the parent table; foreign keys are disabled before BEGIN so no
// dependent transcript, OCR, tag or receipt can be cascaded away during DROP.
fn rebuild_history_url(conn: &Connection, nullable: bool) -> Result<(), String> {
    let indexes = {
        let mut statement = conn.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='history_entries' AND sql IS NOT NULL ORDER BY name").map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        rows
    };
    let version = if legacy_history_version_default(conn)
        .map_err(|e| e.to_string())?
        .is_some()
    {
        "TEXT NOT NULL DEFAULT '2.1.0'"
    } else {
        "TEXT"
    };
    let required = if nullable { "" } else { " NOT NULL" };
    conn.execute_batch(&format!(
        "CREATE TABLE history_entries_rebuilt (
        id TEXT PRIMARY KEY, url TEXT{required}, title TEXT, uploader TEXT,
        filename TEXT, thumbnail TEXT, upload_date TEXT, timestamp INTEGER,
        duration_seconds INTEGER, file_size_bytes INTEGER, sha256 TEXT,
        medium TEXT, source TEXT, platform TEXT, output_path TEXT,
        pinefetch_version {version}, created_at INTEGER NOT NULL,
        completed_at INTEGER, creator_source TEXT, creator_id TEXT, preset_key TEXT
    );
    INSERT INTO history_entries_rebuilt SELECT id,url,title,uploader,filename,thumbnail,
        upload_date,timestamp,duration_seconds,file_size_bytes,sha256,medium,source,
        platform,output_path,pinefetch_version,created_at,completed_at,
        creator_source,creator_id,preset_key FROM history_entries;
    DROP TABLE history_entries;
    ALTER TABLE history_entries_rebuilt RENAME TO history_entries;"
    ))
    .map_err(|e| format!("History URL migration failed: {e}"))?;
    for index in indexes {
        conn.execute_batch(&index).map_err(|e| e.to_string())?;
    }
    Ok(())
}

const LOCAL_MEDIA_COLUMNS_SQL: &str = "
ALTER TABLE history_entries ADD COLUMN provenance TEXT NOT NULL DEFAULT 'online' CHECK (provenance IN ('online','managed_local','external_local') AND ((provenance='online' AND url IS NOT NULL) OR (provenance!='online' AND url IS NULL)));
ALTER TABLE history_entries ADD COLUMN imported_at TEXT;
ALTER TABLE history_entries ADD COLUMN original_path TEXT;
ALTER TABLE history_entries ADD COLUMN width INTEGER;
ALTER TABLE history_entries ADD COLUMN height INTEGER;
ALTER TABLE history_entries ADD COLUMN video_codec TEXT;
ALTER TABLE history_entries ADD COLUMN audio_codec TEXT;
";
fn migrate_local_media(conn: &Connection) -> Result<(), String> {
    rebuild_history_url(conn, true)?;
    conn.execute_batch(LOCAL_MEDIA_COLUMNS_SQL)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) fn restore_schema17_local_media_fixture(conn: &Connection) {
    conn.execute_batch("DROP TABLE IF EXISTS history_text_timing;")
        .unwrap();
    conn.pragma_update(None, "foreign_keys", false).unwrap();
    let tx = conn.unchecked_transaction().unwrap();
    rebuild_history_url(&tx, false).unwrap();
    tx.pragma_update(None, "user_version", 17).unwrap();
    tx.commit().unwrap();
    conn.pragma_update(None, "foreign_keys", true).unwrap();
}

// Retain schema 16 compatibility for profiles that ran the history preset build.
// History no longer records or reads this optional column.
const HISTORY_PRESET_SQL: &str = "ALTER TABLE history_entries ADD COLUMN preset_key TEXT;";

const QUEUE_SQL: &str = r#"
CREATE TABLE queue_state (
    id INTEGER PRIMARY KEY CHECK (id=1),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision>=0),
    snapshot_json TEXT NOT NULL CHECK (length(snapshot_json)<=16777216)
);
INSERT INTO queue_state(id,snapshot_json) VALUES
    (1,'{"format_version":1,"pending":[],"active":null,"interrupted":[],"auto_start":true,"paused":false}');
"#;

// NULL + known=0 is a legacy row, eligible only for exact-stem resolution.
// NULL + known=1 explicitly records a new transcript without retained video.
const TRANSCRIPT_MEDIA_SQL: &str = r#"
ALTER TABLE transcriptions ADD COLUMN media_path TEXT;
ALTER TABLE transcriptions ADD COLUMN media_path_known INTEGER NOT NULL DEFAULT 0
    CHECK (media_path_known IN (0,1) AND (media_path_known=1 OR media_path IS NULL));
"#;

const ID_IMPORT_SQL: &str =
    "ALTER TABLE app_config ADD COLUMN id_import_enabled INTEGER NOT NULL DEFAULT 0;";

// A caption is stored independently of an optional exported text file.
const OPTIONAL_CAPTION_FILES_SQL: &str = r#"
    CREATE TABLE captions_with_optional_files (
        history_entry_id TEXT NOT NULL,
        media_path TEXT NOT NULL,
        caption_path TEXT,
        text TEXT NOT NULL,
        sha256 TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (history_entry_id, media_path),
        FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE CASCADE
    );
    INSERT INTO captions_with_optional_files SELECT history_entry_id, media_path, caption_path, text, sha256, created_at FROM captions;
    DROP TABLE captions;
    ALTER TABLE captions_with_optional_files RENAME TO captions;
    CREATE INDEX idx_captions_sha256 ON captions(sha256);
"#;

#[cfg(test)]
pub(crate) fn restore_schema8_caption_fixture(conn: &Connection) {
    restore_schema10_transcript_fixture(conn);
    conn.execute_batch(
        &OPTIONAL_CAPTION_FILES_SQL.replace("caption_path TEXT,", "caption_path TEXT NOT NULL,"),
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema10_transcript_fixture(conn: &Connection) {
    restore_schema11_queue_fixture(conn);
    conn.execute_batch(
        "ALTER TABLE transcriptions DROP COLUMN media_path_known;
         ALTER TABLE transcriptions DROP COLUMN media_path;",
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema11_queue_fixture(conn: &Connection) {
    restore_schema12_history_indexes_fixture(conn);
    conn.execute_batch("DROP TABLE queue_state;").unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema14_tags_fixture(conn: &Connection) {
    restore_schema15_history_preset_fixture(conn);
    conn.execute_batch("DROP TABLE history_entry_tags; DROP TABLE tags; PRAGMA user_version=14;")
        .unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema15_history_preset_fixture(conn: &Connection) {
    restore_schema16_video_ai_fixture(conn);
    conn.execute_batch(
        "ALTER TABLE history_entries DROP COLUMN preset_key; PRAGMA user_version=15;",
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema16_video_ai_fixture(conn: &Connection) {
    restore_schema17_local_media_fixture(conn);
    conn.execute_batch(
        "DROP TABLE history_ai_chat; DROP TABLE history_ai_summaries; PRAGMA user_version=16;",
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema13_creator_fixture(conn: &Connection) {
    restore_schema14_tags_fixture(conn);
    conn.execute_batch("DROP INDEX idx_history_identity_order; ALTER TABLE history_entries DROP COLUMN creator_source; ALTER TABLE history_entries DROP COLUMN creator_id; DROP TABLE creator_account_insights; PRAGMA user_version=13;").unwrap();
}

#[cfg(test)]
pub(crate) fn restore_schema12_history_indexes_fixture(conn: &Connection) {
    restore_schema13_creator_fixture(conn);

    conn.execute_batch("DROP INDEX idx_history_order; DROP INDEX idx_history_source_order; DROP INDEX idx_history_creator_order;
        CREATE INDEX idx_history_entries_completed_at ON history_entries(completed_at,created_at);
        CREATE INDEX idx_history_account_lookup ON history_entries(source,uploader);").unwrap();
}

const CREATOR_SUBTITLES_SQL: &str =
    "ALTER TABLE app_config ADD COLUMN save_creator_subtitles INTEGER NOT NULL DEFAULT 0;";
const LOCK_TIMEOUT: Duration = Duration::from_secs(3);
// The reported upgraded layout retains this stronger, compatible constraint.
const LEGACY_HISTORY_VERSION: &str = "2.1.0";
const LEGACY_HISTORY_VERSION_SQL: &str = "'2.1.0'";

pub(super) fn legacy_history_version_default(
    conn: &Connection,
) -> rusqlite::Result<Option<&'static str>> {
    let retained: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('history_entries')
         WHERE name='pinefetch_version' AND UPPER(type)='TEXT' AND \"notnull\"=1
           AND pk=0 AND dflt_value=?1)",
        [LEGACY_HISTORY_VERSION_SQL],
        |row| row.get(0),
    )?;
    Ok(retained.then_some(LEGACY_HISTORY_VERSION))
}

// Version 1 adopts the known pre-versioning schemas; version 2 adds only
// import receipts and the minimal processing/output/commit receipt.
const RECEIPTS_SQL: &str = r#"
CREATE TABLE legacy_imports (
    name TEXT PRIMARY KEY NOT NULL,
    completed_at INTEGER NOT NULL
);
CREATE TABLE job_completions (
    job_id TEXT PRIMARY KEY NOT NULL,
    url TEXT NOT NULL,
    output_path TEXT,
    state TEXT NOT NULL CHECK (state IN ('processing', 'output_ready', 'complete')),
    history_entry_id TEXT UNIQUE,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE SET NULL
);
"#;

// Migration 3 is additive; published migrations 1 and 2 stay unchanged.
const OCR_SQL: &str = r#"
CREATE TABLE history_ocr (
    history_entry_id TEXT PRIMARY KEY NOT NULL,
    text TEXT,
    segments_json TEXT,
    source_sha256 TEXT,
    engine TEXT,
    engine_version TEXT,
    settings_json TEXT,
    result_created_at INTEGER,
    last_attempt_id TEXT NOT NULL,
    last_attempt_status TEXT NOT NULL CHECK (last_attempt_status IN ('running', 'completed', 'error', 'cancelled', 'interrupted')),
    last_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE CASCADE
);
"#;

// Migration 4 adds frame storage. Migrations 1–3 remain byte-for-byte unchanged.
const OCR_FRAMES_SQL: &str = r#"
ALTER TABLE history_ocr ADD COLUMN result_revision TEXT;
ALTER TABLE history_ocr ADD COLUMN result_format TEXT CHECK (result_format IN ('frames', 'legacy_text'));
CREATE TABLE history_ocr_frames (
    id TEXT PRIMARY KEY NOT NULL,
    history_entry_id TEXT NOT NULL,
    timestamp_ms INTEGER NOT NULL CHECK (timestamp_ms >= 0),
    frame_key INTEGER CHECK (frame_key IS NULL OR frame_key >= 0),
    full_text TEXT NOT NULL CHECK (full_text != ''),
    blocks_json TEXT NOT NULL,
    FOREIGN KEY (history_entry_id) REFERENCES history_ocr(history_entry_id) ON DELETE CASCADE
);
CREATE INDEX idx_history_ocr_frames_order ON history_ocr_frames(history_entry_id, timestamp_ms, id);
CREATE UNIQUE INDEX idx_history_ocr_frames_sample ON history_ocr_frames(history_entry_id, frame_key);
"#;

const SOCIAL_INSIGHTS_SQL: &str = r#"
CREATE TABLE history_social_insights (
    history_entry_id TEXT PRIMARY KEY NOT NULL,
    source_url TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    fetchary_version TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (length(payload_json) <= 262144),
    FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE CASCADE
);
"#;

const ACCOUNT_INSIGHTS_SQL: &str = r#"
CREATE TABLE history_account_insights (
    source TEXT NOT NULL,
    uploader TEXT NOT NULL,
    profile_url TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    fetchary_version TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (length(payload_json) <= 262144),
    PRIMARY KEY (source, uploader)
);
CREATE INDEX idx_history_account_lookup ON history_entries(source, uploader);
"#;

pub(super) fn open(path: &Path) -> Result<Connection, String> {
    let conn = open_uninitialized(path)?;
    initialize(&conn)?;
    Ok(conn)
}

#[cfg(test)]
pub(super) fn open_with_hook(
    path: &Path,
    hook: impl FnMut(MigrationPoint) -> Result<(), String>,
) -> Result<Connection, String> {
    let conn = open_uninitialized(path)?;
    initialize_with_hook(&conn, hook)?;
    Ok(conn)
}

fn open_uninitialized(path: &Path) -> Result<Connection, String> {
    // Never turn an unreadable/corrupt existing file into a new database.
    match fs::metadata(path) {
        Ok(metadata) => {
            if !metadata.is_file() {
                return Err("SQLite path is not a regular file".into());
            }
            let probe = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| format!("SQLite compatibility read failed: {e}"))?;
            probe
                .busy_timeout(LOCK_TIMEOUT)
                .map_err(|e| e.to_string())?;
            match probe.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)) {
                Ok(version) => {
                    supported_version(version)?;
                }
                Err(rusqlite::Error::SqliteFailure(error, _))
                    if matches!(
                        error.extended_code.get(),
                        rusqlite::ffi::SQLITE_READONLY_ROLLBACK
                            | rusqlite::ffi::SQLITE_READONLY_RECOVERY
                    ) =>
                {
                    // SQLite must roll back spilled, uncommitted pages before
                    // even reading user_version. Permit its native pager
                    // recovery, then check the recovered committed version
                    // before any application pragma/migration/data write.
                    eprintln!(
                        "SQLite interrupted-write recovery required before compatibility check"
                    );
                }
                Err(error) => return Err(format!("SQLite compatibility read failed: {error}")),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("SQLite path could not be inspected: {e}")),
    }
    Connection::open(path).map_err(|e| format!("SQLite open failed: {e}"))
}

fn check_version(conn: &Connection) -> Result<i64, String> {
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|e| format!("SQLite schema version could not be read: {e}"))?;
    supported_version(version)
}

fn supported_version(version: i64) -> Result<i64, String> {
    if !(0..=SCHEMA_VERSION).contains(&version) {
        return Err(format!("Unsupported SQLite schema version {version}; this app supports 0..={SCHEMA_VERSION}. Database preserved."));
    }
    Ok(version)
}

pub(super) fn initialize(conn: &Connection) -> Result<(), String> {
    initialize_with_hook(conn, |_| Ok(()))
}

// A long-running older instance can outlive another process's schema upgrade.
// Recheck compatibility under every application writer reservation as well.
pub(super) fn write_transaction(conn: &Connection) -> Result<Transaction<'_>, String> {
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("SQLite writer lock failed (3 second limit): {e}"))?;
    let version = check_version(&tx)?;
    if version != SCHEMA_VERSION {
        return Err(format!("SQLite schema {version} requires initialization to supported schema {SCHEMA_VERSION}; write refused, database preserved"));
    }
    Ok(tx)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MigrationPoint {
    Compatible,
    BeforeLock,
    Locked,
    BackedUp,
    Adopted,
    Receipts,
    Ocr,
    OcrFrames,
    SocialInsights,
    AccountInsights,
    BrowserCookies,
    CreatorSubtitles,
    OptionalCaptionFiles,
    IdImport,
    TranscriptMedia,
    Queue,
    HistoryIndexes,
    CreatorIdentities,
    Tags,
    HistoryPreset,
    VideoAi,
    LocalMedia,
    TranscriptTiming,
}

pub(super) fn initialize_with_hook(
    conn: &Connection,
    hook: impl FnMut(MigrationPoint) -> Result<(), String>,
) -> Result<(), String> {
    conn.busy_timeout(LOCK_TIMEOUT)
        .map_err(|e| format!("SQLite timeout setup failed: {e}"))?;
    let version = check_version(conn)?;
    // SQLite cannot change FK enforcement inside a transaction. The writer lock,
    // required backup and foreign_key_check still protect the entire upgrade.
    conn.pragma_update(None, "foreign_keys", version == SCHEMA_VERSION)
        .map_err(|e| format!("SQLite foreign key setup failed: {e}"))?;
    let result = initialize_with_hook_inner(conn, hook);
    let restored = conn
        .pragma_update(None, "foreign_keys", true)
        .map_err(|e| format!("SQLite foreign key restoration failed: {e}"));
    result.and(restored)
}

fn initialize_with_hook_inner(
    conn: &Connection,
    mut hook: impl FnMut(MigrationPoint) -> Result<(), String>,
) -> Result<(), String> {
    conn.busy_timeout(LOCK_TIMEOUT)
        .map_err(|e| format!("SQLite timeout setup failed: {e}"))?;
    // One locale-independent comparison for History and OCR. Cache the folded
    // constant query once per statement; NULL titles/creators are non-matches.
    crate::tags::register(conn)?;
    conn.create_scalar_function(
        "pinefetch_contains",
        2,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let Some(text) = ctx.get::<Option<String>>(0)? else {
                return Ok(false);
            };
            let query = ctx.get_or_create_aux(1, |value| {
                value.as_str().map(|query| {
                    crate::unicode_search::key(crate::unicode_search::trim_query(query))
                })
            })?;
            Ok(crate::unicode_search::key(&text).contains(query.as_str()))
        },
    )
    .map_err(|e| e.to_string())?;
    let initial = check_version(conn)?;
    hook(MigrationPoint::Compatible)?;
    if initial == SCHEMA_VERSION {
        return validate_layout(conn, initial);
    }
    hook(MigrationPoint::BeforeLock)?;
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("SQLite migration writer lock failed (3 second limit): {e}"))?;
    hook(MigrationPoint::Locked)?;
    // Another process may have completed the upgrade while we waited.
    let version = check_version(&tx)?;
    validate_layout(&tx, version)?;
    if version == SCHEMA_VERSION {
        return Ok(());
    }
    let has_tables: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%')", [], |r| r.get(0)
    ).map_err(|e| format!("SQLite schema inspection failed: {e}"))?;
    if has_tables {
        check_integrity(&tx)?;
        migration_backup(conn, version)?;
        hook(MigrationPoint::BackedUp)?;
    }
    // Entire upgrade section commits together. No partial baseline on failure.
    if version == 0 {
        adopt_legacy_layout(&tx).map_err(|e| format!("SQLite migration 1 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 1)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::Adopted)?;
    }
    if version < 2 {
        tx.execute_batch(RECEIPTS_SQL)
            .map_err(|e| format!("SQLite migration 2 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 2)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::Receipts)?;
    }
    if version < 3 {
        tx.execute_batch(OCR_SQL)
            .map_err(|e| format!("SQLite migration 3 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 3)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::Ocr)?;
    }
    if version < 4 {
        tx.execute_batch(OCR_FRAMES_SQL)
            .map_err(|e| format!("SQLite migration 4 failed: {e}"))?;
        crate::ocr_store::migrate_frames(&tx).map_err(|e| {
            format!(
                "SQLite OCR frame migration failed: {}. Source data preserved.",
                e.trim_end_matches('.')
            )
        })?;
        tx.pragma_update(None, "user_version", 4)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::OcrFrames)?;
    }
    if version < 5 {
        tx.execute_batch(SOCIAL_INSIGHTS_SQL)
            .map_err(|e| format!("SQLite migration 5 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 5)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::SocialInsights)?;
    }
    if version < 6 {
        tx.execute_batch(ACCOUNT_INSIGHTS_SQL)
            .map_err(|e| format!("SQLite migration 6 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 6)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::AccountInsights)?;
    }
    if version < 7 {
        tx.execute_batch("ALTER TABLE app_config ADD COLUMN youtube_cookie_browser TEXT;")
            .map_err(|e| format!("SQLite migration 7 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 7)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::BrowserCookies)?;
    }
    if version < 8 {
        tx.execute_batch(CREATOR_SUBTITLES_SQL)
            .map_err(|e| format!("SQLite migration 8 failed: {e}"))?;
        tx.execute_batch(crate::subtitles::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
        tx.pragma_update(None, "user_version", 8)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::CreatorSubtitles)?;
    }
    if version < 9 {
        tx.execute_batch(OPTIONAL_CAPTION_FILES_SQL)
            .map_err(|e| format!("SQLite migration 9 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 9)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::OptionalCaptionFiles)?;
    }
    if version < 10 {
        tx.execute_batch(ID_IMPORT_SQL)
            .map_err(|e| format!("SQLite migration 10 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 10)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::IdImport)?;
    }
    if version < 11 {
        tx.execute_batch(TRANSCRIPT_MEDIA_SQL)
            .map_err(|e| format!("SQLite migration 11 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 11)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::TranscriptMedia)?;
    }
    if version < 12 {
        tx.execute_batch(QUEUE_SQL)
            .map_err(|error| format!("SQLite migration 12 failed: {error}"))?;
        tx.pragma_update(None, "user_version", 12)
            .map_err(|error| error.to_string())?;
        hook(MigrationPoint::Queue)?;
    }
    if version < 13 {
        tx.execute_batch(crate::history_query::INDEX_SQL)
            .map_err(|error| format!("SQLite migration 13 failed: {error}"))?;
        tx.pragma_update(None, "user_version", 13)
            .map_err(|error| error.to_string())?;
        hook(MigrationPoint::HistoryIndexes)?;
    }
    if version < 14 {
        tx.execute_batch(crate::creator_identity::SCHEMA_SQL)
            .map_err(|e| format!("SQLite migration 14 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 14)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::CreatorIdentities)?;
    }
    if version < 15 {
        tx.execute_batch(crate::tags::SCHEMA_SQL)
            .map_err(|e| format!("SQLite migration 15 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 15)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::Tags)?;
    }
    if version < 16 {
        tx.execute_batch(HISTORY_PRESET_SQL)
            .map_err(|e| format!("SQLite migration 16 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 16)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::HistoryPreset)?;
    }
    if version < 17 {
        tx.execute_batch(crate::video_ai_store::SCHEMA_SQL)
            .map_err(|e| format!("SQLite migration 17 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 17)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::VideoAi)?;
    }
    if version < 18 {
        migrate_local_media(&tx).map_err(|e| format!("SQLite migration 18 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 18)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::LocalMedia)?;
    }
    if version < 19 {
        tx.execute_batch(crate::transcript_timing::SCHEMA_SQL)
            .map_err(|e| format!("SQLite migration 19 failed: {e}"))?;
        tx.pragma_update(None, "user_version", 19)
            .map_err(|e| e.to_string())?;
        hook(MigrationPoint::TranscriptTiming)?;
    }
    if check_version(&tx)? != SCHEMA_VERSION {
        return Err(
            "SQLite upgrade has no step for the supported schema version; rolled back".into(),
        );
    }
    check_integrity(&tx)?;
    validate_layout(&tx, SCHEMA_VERSION)?;
    tx.commit()
        .map_err(|e| format!("SQLite migration commit failed: {e}"))
}

fn check_integrity(conn: &Connection) -> Result<(), String> {
    let check: String = conn
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| format!("SQLite integrity check failed: {e}"))?;
    if check != "ok" {
        return Err("SQLite integrity check found corruption; database preserved".into());
    }
    let mut stmt = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| e.to_string())?;
    if stmt
        .query([])
        .map_err(|e| e.to_string())?
        .next()
        .map_err(|e| e.to_string())?
        .is_some()
    {
        return Err("SQLite contains orphaned relationships; database preserved".into());
    }
    Ok(())
}

fn migration_backup(conn: &Connection, version: i64) -> Result<(), String> {
    let Some(path) = conn.path().filter(|path| !path.is_empty()) else {
        // Only existing unit-test in-memory connections have no backing file.
        return Ok(());
    };
    let path = Path::new(path);
    let name = path
        .file_name()
        .ok_or("SQLite file name unavailable")?
        .to_string_lossy();
    let backup_path = path.with_file_name(format!(
        "{name}.pre-schema-{version}-{}.sqlite3",
        Uuid::new_v4()
    ));
    let partial = backup_path.with_extension("partial");
    let result = (|| -> Result<(), String> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        let file = options.open(&partial).map_err(|e| e.to_string())?;
        // The migration connection holds BEGIN IMMEDIATE but has not written.
        // A dedicated read-only source sees committed pages including WAL;
        // writers cannot change them. Backing up the writing connection itself
        // would return SQLITE_LOCKED. No nested transactions are involved.
        let source = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        source
            .busy_timeout(LOCK_TIMEOUT)
            .map_err(|e| e.to_string())?;
        source
            .pragma_update(None, "foreign_keys", true)
            .map_err(|e| e.to_string())?;
        let mut destination = Connection::open(&partial).map_err(|e| e.to_string())?;
        {
            let backup = Backup::new(&source, &mut destination).map_err(|e| e.to_string())?;
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                match backup.step(128).map_err(|e| e.to_string())? {
                    StepResult::Done => break,
                    StepResult::More if Instant::now() < deadline => {}
                    _ => return Err("SQLite backup locked or exceeded 30 second limit".into()),
                }
            }
        }
        check_integrity(&destination)?;
        destination.close().map_err(|(_, e)| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        // No-clobber publication; a failed/aborted snapshot stays .partial.
        fs::hard_link(&partial, &backup_path).map_err(|e| e.to_string())?;
        fs::remove_file(&partial).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        fs::File::open(path.parent().ok_or("SQLite parent unavailable")?)
            .and_then(|f| f.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(())
    })();
    result.map_err(|e| {
        format!("Required pre-migration SQLite backup failed: {e}. Upgrade not applied.")
    })
}

#[derive(Debug, PartialEq, Eq)]
struct Column {
    name: String,
    kind: String,
    required: bool,
    default: Option<String>,
    pk: i64,
}

fn columns(conn: &Connection, table: &str) -> rusqlite::Result<Vec<Column>> {
    let mut stmt =
        conn.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info(?1)")?;
    let rows = stmt.query_map([table], |r| {
        Ok(Column {
            name: r.get(0)?,
            kind: r.get::<_, String>(1)?.to_ascii_uppercase(),
            required: r.get(2)?,
            default: r.get(3)?,
            pk: r.get(4)?,
        })
    })?;
    rows.collect()
}

fn foreign_keys(conn: &Connection, table: &str) -> rusqlite::Result<Vec<Vec<String>>> {
    let mut stmt = conn.prepare("SELECT \"table\", \"from\", \"to\", on_update, on_delete FROM pragma_foreign_key_list(?1) ORDER BY id, seq")?;
    let rows = stmt.query_map([table], |r| (0..5).map(|i| r.get(i)).collect())?;
    rows.collect()
}

#[derive(PartialEq, Eq)]
struct IndexColumn {
    name: Option<String>,
    descending: bool,
    collation: String,
}
#[derive(PartialEq, Eq)]
struct IndexDefinition {
    unique: bool,
    columns: Vec<IndexColumn>,
    expression_sql: Option<String>,
}
fn indexes(conn: &Connection, table: &str) -> rusqlite::Result<BTreeMap<String, IndexDefinition>> {
    let mut stmt = conn.prepare("SELECT name, \"unique\" FROM pragma_index_list(?1)")?;
    let names = stmt
        .query_map([table], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, bool>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    names
        .into_iter()
        .map(|(name, unique)| {
            let mut stmt = conn.prepare(
                "SELECT name,desc,coll FROM pragma_index_xinfo(?1) WHERE key=1 ORDER BY seqno",
            )?;
            let columns = stmt
                .query_map([&name], |r| {
                    Ok(IndexColumn {
                        name: r.get(0)?,
                        descending: r.get(1)?,
                        collation: r.get(2)?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let expression_sql = if columns.iter().any(|column| column.name.is_none()) {
                let sql: String = conn.query_row(
                    "SELECT sql FROM sqlite_master WHERE type='index' AND name=?1",
                    [&name],
                    |r| r.get(0),
                )?;
                Some(
                    sql.chars()
                        .filter(|c| !c.is_whitespace())
                        .flat_map(char::to_lowercase)
                        .collect(),
                )
            } else {
                None
            };
            Ok((
                name,
                IndexDefinition {
                    unique,
                    columns,
                    expression_sql,
                },
            ))
        })
        .collect()
}

// Only schema metadata is inspected on ordinary starts. Full integrity/data
// checks are reserved for an actual upgrade.
fn validate_layout(conn: &Connection, version: i64) -> Result<(), String> {
    let reference = Connection::open_in_memory().map_err(|e| e.to_string())?;
    adopt_legacy_layout(&reference).map_err(|e| e.to_string())?;
    if version >= 2 {
        reference
            .execute_batch(RECEIPTS_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 3 {
        reference
            .execute_batch(OCR_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 4 {
        reference
            .execute_batch(OCR_FRAMES_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 5 {
        reference
            .execute_batch(SOCIAL_INSIGHTS_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 6 {
        reference
            .execute_batch(ACCOUNT_INSIGHTS_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 7 {
        reference
            .execute_batch("ALTER TABLE app_config ADD COLUMN youtube_cookie_browser TEXT;")
            .map_err(|e| e.to_string())?;
    }
    if version >= 8 {
        reference
            .execute_batch(CREATOR_SUBTITLES_SQL)
            .map_err(|e| e.to_string())?;
        reference
            .execute_batch(crate::subtitles::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 9 {
        reference
            .execute_batch(OPTIONAL_CAPTION_FILES_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 10 {
        reference
            .execute_batch(ID_IMPORT_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 11 {
        reference
            .execute_batch(TRANSCRIPT_MEDIA_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 12 {
        reference
            .execute_batch(QUEUE_SQL)
            .map_err(|error| error.to_string())?;
    }
    if version >= 13 {
        reference
            .execute_batch(crate::history_query::INDEX_SQL)
            .map_err(|error| error.to_string())?;
    }
    if version >= 14 {
        reference
            .execute_batch(crate::creator_identity::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 15 {
        reference
            .execute_batch(crate::tags::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 16 {
        reference
            .execute_batch(HISTORY_PRESET_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 17 {
        reference
            .execute_batch(crate::video_ai_store::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
    }
    if version >= 18 {
        migrate_local_media(&reference)?;
    }
    if version >= 19 {
        reference
            .execute_batch(crate::transcript_timing::SCHEMA_SQL)
            .map_err(|e| e.to_string())?;
    }
    reference
        .execute_batch("CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
        .map_err(|e| e.to_string())?;
    let mut stmt = conn.prepare("SELECT name, type, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND type != 'index'")
        .map_err(|e| format!("SQLite schema inspection failed: {e}"))?;
    let objects = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    let tables: HashSet<&str> = objects.iter().map(|(name, _, _)| name.as_str()).collect();
    if version >= 19 && !tables.contains("history_text_timing") {
        return Err("Inconsistent schema 19: missing transcript timing; database preserved".into());
    }
    if version >= 17
        && (!tables.contains("history_ai_summaries") || !tables.contains("history_ai_chat"))
    {
        return Err("Inconsistent schema 17: missing video AI tables; database preserved".into());
    }
    if version >= 15 && (!tables.contains("tags") || !tables.contains("history_entry_tags")) {
        return Err("Inconsistent schema 15: missing tag tables; database preserved".into());
    }
    if version >= 14 && !tables.contains("creator_account_insights") {
        return Err(
            "Inconsistent schema 14: missing creator_account_insights; database preserved".into(),
        );
    }
    if version > 0 {
        if version >= 12 && !tables.contains("queue_state") {
            return Err("Inconsistent schema 12: missing queue_state; database preserved".into());
        }
        for name in [
            "app_config",
            "history_entries",
            "link_dump_settings",
            "link_dump_secrets",
            "transcriptions",
            "captions",
        ] {
            if !tables.contains(name) {
                return Err(format!(
                    "Inconsistent schema {version}: missing table {name}; database preserved"
                ));
            }
        }
        if version >= 2
            && (!tables.contains("legacy_imports") || !tables.contains("job_completions"))
        {
            return Err(
                "Inconsistent schema 2: missing completion/import receipts; database preserved"
                    .into(),
            );
        }
        if version >= 3 && !tables.contains("history_ocr") {
            return Err("Inconsistent schema 3: missing history_ocr; database preserved".into());
        }
        if version >= 4 && !tables.contains("history_ocr_frames") {
            return Err(
                "Inconsistent schema 4: missing history_ocr_frames; database preserved".into(),
            );
        }
        if version >= 5 && !tables.contains("history_social_insights") {
            return Err(
                "Inconsistent schema 5: missing history_social_insights; database preserved".into(),
            );
        }
        if version >= 6 && !tables.contains("history_account_insights") {
            return Err(
                "Inconsistent schema 6: missing history_account_insights; database preserved"
                    .into(),
            );
        }
    } else if (tables.contains("captions") || tables.contains("transcriptions"))
        && !tables.contains("history_entries")
    {
        return Err(
            "Unknown legacy schema: metadata without history table; database preserved".into(),
        );
    }
    for (table, kind, sql) in objects {
        let fail = || {
            format!(
                "Unknown/inconsistent SQLite schema {version}: object {table}; database preserved"
            )
        };
        if kind != "table" {
            return Err(fail());
        }
        let expected = columns(&reference, &table).map_err(|e| e.to_string())?;
        if expected.is_empty() {
            return Err(fail());
        }
        let actual = columns(conn, &table).map_err(|e| e.to_string())?;
        let mut actual_names = HashSet::new();
        for column in &actual {
            // Existing code already prefers save_captions when both names
            // exist. Validate the inactive alias, but retain it and its value.
            let retained_caption_alias = table == "app_config"
                && column.name == "save_instagram_captions"
                && actual.iter().any(|c| c.name == "save_captions");
            let legacy_caption =
                version == 0 && table == "app_config" && column.name == "save_instagram_captions";
            let compare_name = if legacy_caption || retained_caption_alias {
                "save_captions"
            } else {
                &column.name
            };
            let Some(wanted) = expected.iter().find(|c| c.name == compare_name) else {
                return Err(fail());
            };
            let retained_history_version = table == "history_entries"
                && column.name == "pinefetch_version"
                && column.required
                && column.default.as_deref() == Some(LEGACY_HISTORY_VERSION_SQL)
                && !wanted.required
                && wanted.default.is_none();
            if column.kind != wanted.kind
                || column.pk != wanted.pk
                || (!retained_history_version
                    && (column.required != wanted.required || column.default != wanted.default))
            {
                return Err(format!("{} (column {})", fail(), column.name));
            }
            if !retained_caption_alias && !actual_names.insert(compare_name.to_string()) {
                return Err(fail());
            }
        }
        for column in &expected {
            // Historical upgrades added these nullable fields/settings. Accept
            // recognizable interrupted legacy subsets too, without rebuilding.
            let legacy_optional = version == 0
                && match table.as_str() {
                    "history_entries" => !matches!(
                        column.name.as_str(),
                        "id" | "url" | "created_at" | "completed_at"
                    ),
                    "app_config" => matches!(
                        column.name.as_str(),
                        "notifications_enabled"
                            | "faster_whisper_model"
                            | "download_video_with_transcript"
                            | "save_captions"
                            | "save_thumbnails"
                            | "legacy_config_json_migrated"
                    ),
                    "transcriptions" => column.name == "language",
                    "captions" => column.name == "sha256",
                    _ => false,
                };
            if !legacy_optional && !actual_names.contains(&column.name) {
                return Err(fail());
            }
        }
        if foreign_keys(conn, &table).map_err(|e| e.to_string())?
            != foreign_keys(&reference, &table).map_err(|e| e.to_string())?
        {
            return Err(format!("{} (foreign keys)", fail()));
        }
        let wanted_indexes = indexes(&reference, &table).map_err(|e| e.to_string())?;
        let actual_indexes = indexes(conn, &table).map_err(|e| e.to_string())?;
        for (name, definition) in &actual_indexes {
            if wanted_indexes.get(name) != Some(definition) {
                return Err(format!("{} (index {name})", fail()));
            }
        }
        for (name, definition) in wanted_indexes {
            if (version > 0 || definition.unique) && actual_indexes.get(&name) != Some(&definition)
            {
                return Err(format!("{} (missing index {name})", fail()));
            }
        }
        let canonical: String = sql
            .chars()
            .filter(|c| !c.is_whitespace())
            .flat_map(char::to_lowercase)
            .collect();
        if matches!(
            table.as_str(),
            "app_config" | "link_dump_settings" | "queue_state"
        ) && !canonical.contains("check(id=1)")
        {
            return Err(format!("{} (singleton constraint)", fail()));
        }
        if table == "queue_state"
            && (!canonical.contains("check(revision>=0)")
                || !canonical.contains("check(length(snapshot_json)<=16777216)"))
        {
            return Err(format!("{} (queue constraints)", fail()));
        }
        if table == "history_entries" && version >= 18
            && !canonical.contains("check(provenancein('online','managed_local','external_local')and((provenance='online'andurlisnotnull)or(provenance!='online'andurlisnull)))")
        {
            return Err(format!("{} (local provenance constraint)", fail()));
        }
        if table == "transcriptions"
            && !canonical.contains("check(\"type\"in('text','textwithtimestamps'))")
        {
            return Err(format!("{} (transcript type constraint)", fail()));
        }
        if table == "transcriptions"
            && version >= 11
            && !canonical
                .contains("check(media_path_knownin(0,1)and(media_path_known=1ormedia_pathisnull))")
        {
            return Err(format!("{} (transcript media constraint)", fail()));
        }
        if table == "history_text_timing"
            && (!canonical.contains("check(source_start_secondsisnullorsource_start_seconds>=0)")
                || !canonical.contains("check(length(segments_json)<=33554432andjson_valid(segments_json)andjson_type(segments_json)='array')"))
        {
            return Err(format!("{} (transcript timing constraints)", fail()));
        }
        if table == "job_completions"
            && !canonical.contains("check(statein('processing','output_ready','complete'))")
        {
            return Err(format!("{} (completion state constraint)", fail()));
        }
        if table == "history_ocr"
            && !canonical.contains("check(last_attempt_statusin('running','completed','error','cancelled','interrupted'))")
        {
            return Err(format!("{} (OCR attempt status constraint)", fail()));
        }
        if version >= 4
            && table == "history_ocr"
            && !canonical.contains("check(result_formatin('frames','legacy_text'))")
        {
            return Err(format!("{} (OCR result format constraint)", fail()));
        }
        if table == "history_ocr_frames"
            && (!canonical.contains("check(timestamp_ms>=0)")
                || !canonical.contains("check(frame_keyisnullorframe_key>=0)")
                || !canonical.contains("check(full_text!='')"))
        {
            return Err(format!("{} (OCR frame constraints)", fail()));
        }
        if matches!(
            table.as_str(),
            "history_social_insights" | "history_account_insights"
        ) && (!canonical.contains("check(fetched_at>=0)")
            || !canonical.contains("check(length(payload_json)<=262144)"))
        {
            return Err(format!("{} (Social Insights constraints)", fail()));
        }
        if matches!(table.as_str(), "history_ai_summaries" | "history_ai_chat") {
            let mut constraints = vec![
                "check(length(transcript_hash)=64)",
                "check(length(metadata_json)<=16384andjson_valid(metadata_json)andjson_type(metadata_json)='object')",
                "check(created_at>=0)",
            ];
            if table == "history_ai_summaries" {
                constraints.extend([
                    "check(length(quick_summary)>0andlength(quick_summary)<=32768)",
                    "check(length(key_takeaways_json)<=65536andjson_valid(key_takeaways_json)andjson_type(key_takeaways_json)='array')",
                    "check(updated_at>=created_at)",
                ]);
            } else {
                constraints.extend([
                    "check(sequence>0)",
                    "check(length(question)>0andlength(question)<=16000)",
                    "check(length(answer)>0andlength(answer)<=65536)",
                ]);
            }
            if constraints
                .iter()
                .any(|constraint| !canonical.contains(*constraint))
            {
                return Err(format!("{} (video AI constraints)", fail()));
            }
        }
        if version < SCHEMA_VERSION {
            // SQLite's historical TEXT PRIMARY KEY permits NULL. Refuse
            // conflicting legacy identities rather than guessing a new ID.
            for column in actual.iter().filter(|c| c.pk > 0) {
                let query = format!(
                    "SELECT EXISTS(SELECT 1 FROM \"{table}\" WHERE \"{}\" IS NULL)",
                    column.name
                );
                let bad: bool = conn
                    .query_row(&query, [], |r| r.get(0))
                    .map_err(|e| e.to_string())?;
                if bad {
                    return Err(format!("{} (null identity)", fail()));
                }
            }
        }
    }
    Ok(())
}

fn adopt_legacy_layout(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"

        CREATE TABLE IF NOT EXISTS link_dump_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            server_enabled INTEGER NOT NULL DEFAULT 1,
            host TEXT NOT NULL DEFAULT '127.0.0.1',
            port INTEGER NOT NULL DEFAULT 2255,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        INSERT OR IGNORE INTO link_dump_settings (
            id,
            server_enabled,
            host,
            port,
            created_at,
            updated_at
        ) VALUES (
            1,
            1,
            '127.0.0.1',
            2255,
            datetime('now'),
            datetime('now')
        );

        CREATE TABLE IF NOT EXISTS app_config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            yt_dlp_path TEXT,
            default_output_dir TEXT,
            selected_preset_key TEXT,
            faster_whisper_model TEXT NOT NULL DEFAULT 'base',
            download_video_with_transcript INTEGER NOT NULL DEFAULT 0,
            save_captions INTEGER NOT NULL DEFAULT 0,
            save_thumbnails INTEGER NOT NULL DEFAULT 0,
            magic_import_enabled INTEGER NOT NULL DEFAULT 1,
            cut_at_timestamp_enabled INTEGER NOT NULL DEFAULT 1,
            last_download_url TEXT,
            legacy_config_json_migrated INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        INSERT OR IGNORE INTO app_config (
            id,
            yt_dlp_path,
            default_output_dir,
            selected_preset_key,
            magic_import_enabled,
            cut_at_timestamp_enabled,
            last_download_url,
            created_at,
            updated_at
        ) VALUES (
            1,
            NULL,
            NULL,
            'best',
            1,
            1,
            NULL,
            datetime('now'),
            datetime('now')
        );

        CREATE TABLE IF NOT EXISTS link_dump_secrets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            secret_hash TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            last_used_at TEXT,
            revoked_at TEXT,
            deleted_at TEXT
        );


        CREATE TABLE IF NOT EXISTS history_entries (
            id TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            title TEXT,
            uploader TEXT,
            filename TEXT,
            thumbnail TEXT,
            upload_date TEXT,
            timestamp INTEGER,
            duration_seconds INTEGER,
            file_size_bytes INTEGER,
            sha256 TEXT,
            medium TEXT,
            source TEXT,
            platform TEXT,
            output_path TEXT,
            pinefetch_version TEXT,
            created_at INTEGER NOT NULL,
            completed_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS transcriptions (
            id TEXT PRIMARY KEY,
            history_entry_id TEXT NOT NULL UNIQUE,
            text TEXT NOT NULL,
            "type" TEXT NOT NULL CHECK ("type" IN ('text', 'text with timestamps')),
            language TEXT,
            FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS captions (
            history_entry_id TEXT NOT NULL,
            media_path TEXT NOT NULL,
            caption_path TEXT NOT NULL,
            text TEXT NOT NULL,
            sha256 TEXT,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (history_entry_id, media_path),
            FOREIGN KEY (history_entry_id) REFERENCES history_entries(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_link_dump_secrets_active
            ON link_dump_secrets(revoked_at, deleted_at);

        CREATE INDEX IF NOT EXISTS idx_history_entries_completed_at
            ON history_entries(completed_at, created_at);

        "#,
    )?;

    ensure_app_config_notifications_enabled_column(conn)?;
    ensure_app_config_faster_whisper_model_column(conn)?;
    ensure_app_config_download_video_with_transcript_column(conn)?;
    ensure_app_config_save_captions_column(conn)?;
    ensure_app_config_save_thumbnails_column(conn)?;
    ensure_app_config_legacy_migration_column(conn)?;
    for name in [
        "title",
        "filename",
        "thumbnail",
        "upload_date",
        "platform",
        "output_path",
    ] {
        ensure_history_entries_text_column(conn, name)?;
    }
    ensure_history_entries_timestamp_column(conn)?;
    ensure_history_entries_duration_seconds_column(conn)?;
    ensure_history_entries_file_size_bytes_column(conn)?;
    ensure_history_entries_text_column(conn, "sha256")?;
    ensure_history_entries_text_column(conn, "uploader")?;
    ensure_history_entries_text_column(conn, "medium")?;
    ensure_history_entries_text_column(conn, "source")?;
    ensure_history_entries_text_column(conn, "pinefetch_version")?;
    ensure_transcriptions_language_column(conn)?;
    ensure_captions_sha256_column(conn)?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_history_entries_sha256 ON history_entries(sha256);
         CREATE INDEX IF NOT EXISTS idx_captions_sha256 ON captions(sha256);",
    )?;
    backfill_history_sources(conn)?;
    Ok(())
}

fn ensure_transcriptions_language_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('transcriptions') WHERE name = 'language')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute("ALTER TABLE transcriptions ADD COLUMN language TEXT", [])?;
    }
    Ok(())
}

fn ensure_app_config_notifications_enabled_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'notifications_enabled')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute(
            "ALTER TABLE app_config ADD COLUMN notifications_enabled INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

fn ensure_app_config_faster_whisper_model_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'faster_whisper_model')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute(
            "ALTER TABLE app_config ADD COLUMN faster_whisper_model TEXT NOT NULL DEFAULT 'base'",
            [],
        )?;
    }
    Ok(())
}

fn ensure_app_config_download_video_with_transcript_column(
    conn: &Connection,
) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'download_video_with_transcript')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute(
            "ALTER TABLE app_config ADD COLUMN download_video_with_transcript INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

fn ensure_app_config_save_captions_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'save_captions')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        let has_instagram_column: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'save_instagram_captions')",
            [],
            |row| row.get(0),
        )?;
        if has_instagram_column {
            conn.execute(
                "ALTER TABLE app_config RENAME COLUMN save_instagram_captions TO save_captions",
                [],
            )?;
        } else {
            conn.execute(
                "ALTER TABLE app_config ADD COLUMN save_captions INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
    }
    Ok(())
}

fn ensure_app_config_save_thumbnails_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'save_thumbnails')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute(
            "ALTER TABLE app_config ADD COLUMN save_thumbnails INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    Ok(())
}

fn ensure_app_config_legacy_migration_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_config') WHERE name = 'legacy_config_json_migrated')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute(
            "ALTER TABLE app_config ADD COLUMN legacy_config_json_migrated INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }

    let already_migrated: i64 = conn.query_row(
        "SELECT legacy_config_json_migrated FROM app_config WHERE id = 1",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    if already_migrated != 0 {
        return Ok(());
    }

    let has_legacy_meta: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_meta')",
        [],
        |row| row.get(0),
    )?;
    if has_legacy_meta {
        let migrated: Option<String> = conn
            .query_row(
                "SELECT value FROM app_meta WHERE key = ?1",
                params![LEGACY_CONFIG_MIGRATION_KEY],
                |row| row.get(0),
            )
            .optional()?;
        if migrated.as_deref() == Some("1") {
            conn.execute(
                "UPDATE app_config SET legacy_config_json_migrated = 1 WHERE id = 1",
                [],
            )?;
        }
    }
    Ok(())
}

fn backfill_history_sources(conn: &Connection) -> rusqlite::Result<()> {
    let entries = {
        let mut stmt = conn.prepare(
            "SELECT id, url FROM history_entries WHERE source IS NULL OR TRIM(source) = ''",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };

    for (id, url) in entries {
        if let Some(source) = source_from_url(&url) {
            conn.execute(
                "UPDATE history_entries SET source = ?1 WHERE id = ?2",
                params![source, id],
            )?;
        }
    }

    Ok(())
}

fn ensure_history_entries_timestamp_column(conn: &Connection) -> rusqlite::Result<()> {
    ensure_history_entries_integer_column(conn, "timestamp")
}

fn ensure_history_entries_duration_seconds_column(conn: &Connection) -> rusqlite::Result<()> {
    ensure_history_entries_integer_column(conn, "duration_seconds")
}

fn ensure_history_entries_file_size_bytes_column(conn: &Connection) -> rusqlite::Result<()> {
    ensure_history_entries_integer_column(conn, "file_size_bytes")
}

fn ensure_history_entries_integer_column(
    conn: &Connection,
    column_name: &str,
) -> rusqlite::Result<()> {
    ensure_history_entries_column(conn, column_name, "INTEGER")
}

fn ensure_history_entries_text_column(
    conn: &Connection,
    column_name: &str,
) -> rusqlite::Result<()> {
    ensure_history_entries_column(conn, column_name, "TEXT")
}

fn ensure_captions_sha256_column(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('captions') WHERE name = 'sha256')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        conn.execute("ALTER TABLE captions ADD COLUMN sha256 TEXT", [])?;
    }
    Ok(())
}

fn ensure_history_entries_column(
    conn: &Connection,
    column_name: &str,
    column_type: &str,
) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(history_entries)")?;
    let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for column in columns {
        if column? == column_name {
            return Ok(());
        }
    }
    drop(stmt);

    conn.execute(
        &format!("ALTER TABLE history_entries ADD COLUMN {column_name} {column_type}"),
        [],
    )?;
    Ok(())
}

pub(crate) const LEGACY_CONFIG_MIGRATION_KEY: &str = "legacy_config_json_migrated";

pub(crate) struct Database {
    connection: std::sync::Mutex<Connection>,
    analysis: std::sync::Mutex<()>,
}
impl Database {
    pub(crate) fn new(connection: Connection) -> Self {
        Self {
            connection: std::sync::Mutex::new(connection),
            analysis: std::sync::Mutex::new(()),
        }
    }
    // Keep large snapshots/CPU work bounded to one request per profile. This
    // gate is acquired before the connection, so queued analyses cannot hold it.
    pub(crate) fn analyze<T>(
        &self,
        analyze: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        #[cfg(test)]
        crate::db_contention_tests::analysis_waiting();
        let _analysis = self
            .analysis
            .lock()
            .map_err(|_| "Database analysis lock poisoned")?;
        analyze()
    }

    // The callback returns owned data. Both the SQLite read transaction and the
    // shared connection lock end before callers perform CPU-heavy analysis.
    pub(crate) fn read_snapshot<T>(
        &self,
        read: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<T, String> {
        #[cfg(test)]
        let waiting = Instant::now();
        let conn = self.lock().map_err(|_| "SQLite lock poisoned")?;
        #[cfg(test)]
        let acquired = Instant::now();
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        let snapshot = read(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        drop(conn);
        #[cfg(test)]
        SNAPSHOT_WORK.with(|work| {
            work.set(SnapshotWork {
                waiting: acquired.duration_since(waiting),
                held: acquired.elapsed(),
            })
        });
        Ok(snapshot)
    }

    pub(crate) fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, Connection>> {
        self.connection.lock()
    }
}

#[cfg(test)]
#[derive(Clone, Copy, Default)]
pub(crate) struct SnapshotWork {
    pub(crate) waiting: Duration,
    pub(crate) held: Duration,
}
#[cfg(test)]
thread_local! {
    static SNAPSHOT_WORK: std::cell::Cell<SnapshotWork> = const { std::cell::Cell::new(SnapshotWork { waiting: Duration::ZERO, held: Duration::ZERO }) };
}
#[cfg(test)]
pub(crate) fn last_snapshot_work() -> SnapshotWork {
    SNAPSHOT_WORK.with(std::cell::Cell::get)
}

#[cfg(test)]
mod history_preset_migration_tests {
    use super::*;

    #[test]
    fn history_preset_migration_rolls_back_preserves_rows_and_leaves_legacy_presets_unknown() {
        let conn = Connection::open_in_memory().unwrap();
        initialize(&conn).unwrap();
        restore_schema15_history_preset_fixture(&conn);
        conn.execute_batch(
            "UPDATE app_config SET selected_preset_key='text';
             INSERT INTO history_entries(id,url,title,filename,medium,created_at) VALUES
                ('video','https://example.com/video','Original video','video_best.mp4','video',1),
                ('audio','https://example.com/audio','Original audio','audio.mp3','audio',2),
                ('text','https://example.com/text','Original transcript','text_timestamps.txt','transcript',3);",
        )
        .unwrap();

        let error = initialize_with_hook(&conn, |point| {
            if point == MigrationPoint::HistoryPreset {
                Err("synthetic history preset migration failure".into())
            } else {
                Ok(())
            }
        })
        .unwrap_err();
        assert!(error.contains("synthetic history preset migration failure"));
        assert_eq!(check_version(&conn).unwrap(), 15);
        assert!(!columns(&conn, "history_entries")
            .unwrap()
            .iter()
            .any(|column| column.name == "preset_key"));

        initialize(&conn).unwrap();
        assert_eq!(check_version(&conn).unwrap(), SCHEMA_VERSION);
        let unknown: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM history_entries WHERE preset_key IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(unknown, 3);
        let preserved: (String, String, i64, String) = conn
            .query_row(
                "SELECT title,filename,created_at,(SELECT selected_preset_key FROM app_config) FROM history_entries WHERE id='video'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            preserved,
            (
                "Original video".into(),
                "video_best.mp4".into(),
                1,
                "text".into()
            )
        );

        conn.execute(
            "INSERT INTO history_entries(id,url,created_at,preset_key) VALUES ('new','https://example.com/new',4,'1080')",
            [],
        )
        .unwrap();
        initialize(&conn).unwrap();
        let stored: String = conn
            .query_row(
                "SELECT preset_key FROM history_entries WHERE id='new'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, "1080");
    }
}

#[cfg(test)]
mod local_media_migration_tests {
    use super::*;

    fn populated_schema17() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        initialize(&conn).unwrap();
        restore_schema17_local_media_fixture(&conn);
        conn.execute_batch(
            "INSERT INTO history_entries(id,url,title,created_at,creator_source,creator_id,preset_key)
                VALUES ('keep','https://example.com/keep','Original',7,'youtube','creator','best');
             INSERT INTO transcriptions(id,history_entry_id,text,type,language,media_path,media_path_known)
                VALUES ('transcript','keep','Saved words','text','de','/original/video.mp4',1);
             INSERT INTO captions(history_entry_id,media_path,caption_path,text,created_at)
                VALUES ('keep','/original/video.mp4',NULL,'Saved description',7);
             INSERT INTO history_ocr(history_entry_id,text,last_attempt_id,last_attempt_status,last_attempt_at)
                VALUES ('keep','Saved OCR','attempt','completed',7);
             INSERT INTO history_ocr_frames(id,history_entry_id,timestamp_ms,full_text,blocks_json)
                VALUES ('frame','keep',1000,'Saved frame','[]');
             INSERT INTO tags(id,name,name_key,color,created_at,updated_at) VALUES ('tag','Keep','keep','#123456',7,7);
             INSERT INTO history_entry_tags(history_entry_id,tag_id,created_at) VALUES ('keep','tag',7);
             INSERT INTO history_subtitles(history_entry_id,path,language,format,text)
                VALUES ('keep','/original/subtitle.vtt','de','vtt','Saved subtitles');
             INSERT INTO job_completions(job_id,url,state,history_entry_id,updated_at)
                VALUES ('job','https://example.com/keep','complete','keep',7);
             INSERT INTO history_ai_summaries(history_entry_id,transcript_hash,generation_id,quick_summary,key_takeaways_json,metadata_json,created_at,updated_at)
                VALUES ('keep',printf('%064d',0),'generation','Saved summary','[]','{}',7,7);
             INSERT INTO history_ai_chat(id,history_entry_id,transcript_hash,sequence,question,answer,metadata_json,created_at)
                VALUES ('chat','keep',printf('%064d',0),1,'Saved question','Saved answer','{}',7);",
        ).unwrap();
        conn
    }

    #[test]
    fn local_media_migration_preserves_related_records_and_nullable_urls() {
        let conn = populated_schema17();
        initialize(&conn).unwrap();
        assert_eq!(check_version(&conn).unwrap(), SCHEMA_VERSION);
        for table in [
            "transcriptions",
            "captions",
            "history_ocr",
            "history_ocr_frames",
            "history_entry_tags",
            "history_subtitles",
            "job_completions",
            "history_ai_summaries",
            "history_ai_chat",
        ] {
            let count: u64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 1, "preserve {table}");
        }
        let preserved: (String,String,String,String) = conn.query_row("SELECT title,creator_source,creator_id,preset_key FROM history_entries WHERE id='keep'", [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).unwrap();
        assert_eq!(
            preserved,
            (
                "Original".into(),
                "youtube".into(),
                "creator".into(),
                "best".into()
            )
        );
        conn.execute("INSERT INTO history_entries(id,url,created_at,source,provenance,original_path) VALUES ('local',NULL,8,'local','external_local','/media/song.mp3')", []).unwrap();
        initialize(&conn).unwrap();
        check_integrity(&conn).unwrap();
        let keys: bool = conn
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .unwrap();
        assert!(keys);
        // Foreign keys remain live after rebuilding the parent.
        conn.execute("DELETE FROM history_entries WHERE id='keep'", [])
            .unwrap();
        let transcripts: u64 = conn
            .query_row("SELECT COUNT(*) FROM transcriptions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(transcripts, 0);
    }

    #[test]
    fn local_media_migration_rolls_back_every_record_and_restores_foreign_keys() {
        let conn = populated_schema17();
        let error = initialize_with_hook(&conn, |point| {
            if point == MigrationPoint::LocalMedia {
                Err("synthetic local media migration failure".into())
            } else {
                Ok(())
            }
        })
        .unwrap_err();
        assert!(error.contains("synthetic local media"));
        assert_eq!(check_version(&conn).unwrap(), 17);
        let nullable: bool = conn
            .query_row(
                "SELECT NOT \"notnull\" FROM pragma_table_info('history_entries') WHERE name='url'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!nullable);
        let words: String = conn
            .query_row(
                "SELECT text FROM transcriptions WHERE history_entry_id='keep'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(words, "Saved words");
        let keys: bool = conn
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .unwrap();
        assert!(keys);
        initialize(&conn).unwrap();
        check_integrity(&conn).unwrap();
    }
}
