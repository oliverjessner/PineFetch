//! Internal citation timing, independent of the user's TXT export preference.
//! An absent offset means that local time cannot be mapped to the source.
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

pub(crate) const SCHEMA_SQL: &str = "CREATE TABLE history_text_timing (
    history_entry_id TEXT PRIMARY KEY NOT NULL REFERENCES history_entries(id) ON DELETE CASCADE,
    source_start_seconds REAL CHECK(source_start_seconds IS NULL OR source_start_seconds>=0),
    segments_json TEXT NOT NULL DEFAULT '[]' CHECK(length(segments_json)<=33554432 AND json_valid(segments_json) AND json_type(segments_json)='array')
);";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct TranscriptSegment {
    pub(crate) id: String,
    pub(crate) start_ms: u64,
    pub(crate) end_ms: u64,
    pub(crate) text: String,
}

pub(crate) fn segments_from_json(json: &str) -> Result<Vec<TranscriptSegment>, String> {
    let segments: Vec<TranscriptSegment> =
        serde_json::from_str(json).map_err(|e| format!("Transcript timing read failed: {e}"))?;
    if segments.iter().enumerate().any(|(index, segment)| {
        segment.id != format!("segment-{index}")
            || segment.end_ms < segment.start_ms
            || segment.text.is_empty()
    }) {
        return Err("Transcript timing is invalid".into());
    }
    Ok(segments)
}

pub(crate) fn set_source_offset(
    conn: &Connection,
    id: &str,
    source_start_seconds: f64,
) -> Result<(), String> {
    if !source_start_seconds.is_finite() || source_start_seconds < 0.0 {
        return Err("Source timing is invalid".into());
    }
    conn.execute(
        "INSERT INTO history_text_timing(history_entry_id,source_start_seconds) VALUES(?1,?2)
         ON CONFLICT(history_entry_id) DO UPDATE SET source_start_seconds=excluded.source_start_seconds",
        params![id, source_start_seconds],
    )
    .map_err(|e| format!("Source timing save failed: {e}"))?;
    Ok(())
}

pub(crate) fn set_segments(
    conn: &Connection,
    id: &str,
    segments: &[TranscriptSegment],
) -> Result<(), String> {
    let json = serde_json::to_string(segments).map_err(|e| e.to_string())?;
    // Validate before writing even when data came from a subprocess.
    segments_from_json(&json)?;
    conn.execute(
        "INSERT INTO history_text_timing(history_entry_id,segments_json) VALUES(?1,?2)
         ON CONFLICT(history_entry_id) DO UPDATE SET segments_json=excluded.segments_json",
        params![id, json],
    )
    .map_err(|e| format!("Transcript timing save failed: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_entry(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO history_entries(id,url,filename,medium,created_at)
                VALUES('old','https://www.youtube.com/watch?v=abcdefghijk&t=61s','old.txt','transcript',1);
             INSERT INTO transcriptions(id,history_entry_id,text,type,language)
                VALUES('transcript','old','Exact words 🌲','text','de');",
        )
        .unwrap();
    }

    #[test]
    fn migration_preserves_old_transcripts_without_inventing_offset_from_url() {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::initialize(&conn).unwrap();
        conn.execute_batch("DROP TABLE history_text_timing; PRAGMA user_version=18;")
            .unwrap();
        legacy_entry(&conn);
        crate::database::initialize(&conn).unwrap();
        let transcript = crate::history::get_history_transcript_in_conn(&conn, "old")
            .unwrap()
            .unwrap();
        assert_eq!(transcript.text, "Exact words 🌲");
        assert_eq!(transcript.transcription_type, "text");
        assert_eq!(transcript.source_start_seconds, None);
        assert!(transcript.segments.is_empty());
        crate::database::initialize(&conn).unwrap();
        assert_eq!(crate::database::SCHEMA_VERSION, 19);
    }

    #[test]
    fn migration_failure_rolls_back_and_keeps_old_text() {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::initialize(&conn).unwrap();
        conn.execute_batch("DROP TABLE history_text_timing; PRAGMA user_version=18;")
            .unwrap();
        legacy_entry(&conn);
        crate::database::initialize_with_hook(&conn, |point| {
            if point == crate::database::MigrationPoint::TranscriptTiming {
                Err("synthetic timing migration failure".into())
            } else {
                Ok(())
            }
        })
        .unwrap_err();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, 18);
        let text: String = conn
            .query_row("SELECT text FROM transcriptions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(text, "Exact words 🌲");
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='history_text_timing')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!exists);
    }

    #[test]
    fn segment_times_remain_local_and_offsets_are_stored_once() {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::initialize(&conn).unwrap();
        legacy_entry(&conn);
        let segments = vec![TranscriptSegment {
            id: "segment-0".into(),
            start_ms: 0,
            end_ms: 2345,
            text: "Exact words 🌲".into(),
        }];
        set_source_offset(&conn, "old", 61.5).unwrap();
        set_segments(&conn, "old", &segments).unwrap();
        let transcript = crate::history::get_history_transcript_in_conn(&conn, "old")
            .unwrap()
            .unwrap();
        assert_eq!(transcript.source_start_seconds, Some(61.5));
        assert_eq!(transcript.segments, segments);
        assert_eq!(transcript.text, "Exact words 🌲");
        set_source_offset(&conn, "old", 0.0).unwrap();
        let transcript = crate::history::get_history_transcript_in_conn(&conn, "old")
            .unwrap()
            .unwrap();
        assert_eq!(transcript.source_start_seconds, Some(0.0));
        assert_eq!(transcript.segments, segments);
        conn.execute("DELETE FROM history_entries WHERE id='old'", [])
            .unwrap();
        let count: u64 = conn
            .query_row("SELECT count(*) FROM history_text_timing", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn invalid_timing_is_rejected_without_writing() {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::initialize(&conn).unwrap();
        legacy_entry(&conn);
        for offset in [-1.0, f64::NAN, f64::INFINITY] {
            assert!(set_source_offset(&conn, "old", offset).is_err());
        }
        for json in [
            "{}",
            r#"[{"id":"segment-1","start_ms":0,"end_ms":1,"text":"words"}]"#,
            r#"[{"id":"segment-0","start_ms":2,"end_ms":1,"text":"words"}]"#,
            r#"[{"id":"segment-0","start_ms":0,"end_ms":1,"text":""}]"#,
        ] {
            assert!(segments_from_json(json).is_err());
        }
    }

    #[test]
    fn structured_whisper_output_keeps_zero_and_millisecond_segment_times() {
        use crate::media_tools::{parse_transcription_line, TranscriptionLine};
        let line = r#"pinefetch_segment:{"id":"segment-0","start_ms":0,"end_ms":3723125,"text":"Grüße 🌲 — Grüße"}"#;
        assert_eq!(
            parse_transcription_line(line),
            TranscriptionLine::Segment(TranscriptSegment {
                id: "segment-0".into(),
                start_ms: 0,
                end_ms: 3723125,
                text: "Grüße 🌲 — Grüße".into()
            })
        );
        for line in [
            "pinefetch_segment:{bad}",
            r#"pinefetch_segment:{"id":"segment-0","start_ms":2,"end_ms":1,"text":"Words"}"#,
        ] {
            assert_eq!(parse_transcription_line(line), TranscriptionLine::Log(line));
        }
    }

    #[test]
    fn integration_plain_export_keeps_timing_without_assuming_stream_copy_cut_origin() {
        use crate::completion::{complete_files_with_hook, CompletionFiles, CompletionPoint};
        use crate::download_rules::{prepare_download_job, request_from_preset, DownloadOptions};
        use crate::models::AppConfig;
        use crate::presets::download_preset_for_key;
        use crate::test_support::TempRoot;
        let root = TempRoot::new("transcript-citation-timing");
        let data = root.path("data");
        let config = root.path("config");
        let state = crate::startup::load_from_dirs(&data, &config).unwrap();
        let segments = vec![TranscriptSegment {
            id: "segment-0".into(),
            start_ms: 0,
            end_ms: 3125,
            text: "Exact words 🌲".into(),
        }];
        for cut_enabled in [false, true] {
            let id = if cut_enabled { "trimmed" } else { "full" };
            let path = root.path(format!("{id}.txt"));
            std::fs::write(&path, "Exact words 🌲\n").unwrap();
            let mut job = prepare_download_job(
                request_from_preset(
                    download_preset_for_key(Some("best")),
                    "https://www.youtube.com/watch?v=abcdefghijk&t=61.5s".into(),
                    cut_enabled,
                ),
                DownloadOptions::from(&AppConfig::default()),
                root.root().to_string_lossy().into_owned(),
                id.into(),
            );
            job.transcribe_text = true;
            job.transcribe_timestamps = false;
            crate::completion::begin(&state.db, &job).unwrap();
            let files = || CompletionFiles {
                path: path.to_str(),
                retained_media_path: None,
                info: None,
                captions: &[],
                subtitles: &[],
                language: Some("de"),
                transcript_segments: &segments,
            };
            assert!(complete_files_with_hook(&state.db, &job, files(), |point| {
                if point == CompletionPoint::Transcript {
                    Err("synthetic rollback".into())
                } else {
                    Ok(())
                }
            })
            .is_err());
            let timing_exists: bool = state
                .db
                .lock()
                .unwrap()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM history_text_timing WHERE history_entry_id=?1)",
                    [id],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(!timing_exists);
            complete_files_with_hook(&state.db, &job, files(), |_| Ok(())).unwrap();
        }
        drop(state);
        let reopened = crate::startup::load_from_dirs(&data, &config).unwrap();
        for (id, offset) in [("full", Some(0.0)), ("trimmed", None)] {
            let transcript = crate::history::get_history_transcript_from_db(&reopened.db, id)
                .unwrap()
                .unwrap();
            assert_eq!(transcript.text, "Exact words 🌲\n");
            assert_eq!(transcript.transcription_type, "text");
            assert_eq!(transcript.segments, segments);
            assert_eq!(transcript.source_start_seconds, offset);
        }
    }
}
