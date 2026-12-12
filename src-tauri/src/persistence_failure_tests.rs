//! Completion and saved-data failures use real SQLite and isolated synthetic files.
use crate::completion;
use crate::config::{load_config_from_db, update_config};
use crate::database;
use crate::download::{
    build_timestamp_cut_output_path, resolve_existing_output_path_fallback,
    select_existing_output_fallback, select_existing_output_path,
};
use crate::history::{
    get_history_caption_from_db, get_history_details_from_db, get_history_transcript_from_db,
    list_history_page_from_db,
};
use crate::models::{
    DownloadJob, DownloadState, DownloadStateEvent, HistoryTranscriptFileUnavailableReason,
    SavedCaption,
};
use crate::state::AppState;
use crate::test_support::{FakeProcess, TempRoot};
use rusqlite::{params, Connection};
use std::fs;

fn state(root: &TempRoot) -> AppState {
    let conn = database::open(&root.path("pinefetch.sqlite3")).unwrap();
    AppState::new(load_config_from_db(&conn).unwrap(), conn)
}

fn job(root: &TempRoot, id: &str, transcript: bool) -> DownloadJob {
    DownloadJob {
        id: id.into(),
        url: "https://www.youtube.com/watch?v=synthetic".into(),
        format: "best".into(),
        output_dir: root.root().to_string_lossy().into_owned(),
        extract_audio: false,
        audio_format: None,
        transcribe_text: transcript,
        transcribe_timestamps: transcript,
        faster_whisper_model: "base".into(),
        download_video_with_transcript: false,
        save_captions: false,
        save_thumbnails: false,
        save_creator_subtitles: false,
        title: Some("Synthetic Grüße 🌲".into()),
        uploader: None,
        thumbnail: None,
        upload_date: None,
        timestamp: None,
        duration_seconds: None,
        cut_start_time: None,
        filename_suffix: None,
    }
}

fn assert_uncommitted(conn: &Connection, id: &str, expected_receipt: &str) {
    let counts: (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT (SELECT COUNT(*) FROM history_entries),
                    (SELECT COUNT(*) FROM captions),
                    (SELECT COUNT(*) FROM transcriptions),
                    (SELECT COUNT(*) FROM history_subtitles)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(counts, (0, 0, 0, 0));
    let receipt: (String, Option<String>) = conn
        .query_row(
            "SELECT state,history_entry_id FROM job_completions WHERE job_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(receipt, (expected_receipt.into(), None));
}

fn failed_completion_is_an_error(
    job: &DownloadJob,
    path: Option<&str>,
    result: Result<(), String>,
) {
    assert!(result.is_err());
    let mut event = DownloadStateEvent {
        id: job.id.clone(),
        state: DownloadState::Success,
        exit_code: Some(0),
        error: None,
        output_path: path.map(str::to_owned),
    };
    event.apply_result(result);
    assert_eq!(event.state, DownloadState::Error);
    assert!(event.error.is_some());
    assert_eq!(event.output_path.as_deref(), path);
}

#[test]
fn integration_transcript_file_reason_preserves_text_and_retained_media_without_a_sidecar() {
    use HistoryTranscriptFileUnavailableReason::{FileUnavailable, TranscriptFileMissing};
    let root = TempRoot::new("transcript-file-reason");
    let state = state(&root);
    let mut job = job(&root, "retained-transcript", true);
    job.download_video_with_transcript = true;
    let output = root.path("transcript.txt");
    let media = root.path("retained.mp4");
    let text = "Saved transcript Grüße 🌲";
    fs::write(&output, text).unwrap();
    fs::write(&media, b"retained synthetic video").unwrap();
    completion::begin(&state.db, &job).unwrap();
    completion::complete_files_with_hook(
        &state.db,
        &job,
        completion::CompletionFiles {
            path: output.to_str(),
            retained_media_path: media.to_str(),
            info: None,
            captions: &[],
            subtitles: &[],
            language: Some("de"),
            transcript_segments: &[],
        },
        |_| Ok(()),
    )
    .unwrap();
    fs::remove_file(&output).unwrap();
    assert_transcript_file_reason(&state, &job.id, TranscriptFileMissing);
    let content = get_history_transcript_from_db(&state.db, &job.id)
        .unwrap()
        .unwrap();
    assert_eq!(content.text, text);
    assert_eq!(
        serde_json::to_value(&content).unwrap()["file_unavailable_reason"],
        "transcript_file_missing"
    );
    assert_eq!(
        crate::history::local_history_media_path(&state.db, &job.id).unwrap(),
        fs::canonicalize(&media).unwrap()
    );
    fs::write(&output, text).unwrap();
    let restored = get_history_details_from_db(&state.db, &job.id)
        .unwrap()
        .unwrap()
        .transcript
        .unwrap();
    assert!(restored.file_available);
    assert!(restored.file_unavailable_reason.is_none());
    assert!(serde_json::to_value(restored)
        .unwrap()
        .get("file_unavailable_reason")
        .is_none());
    fs::remove_file(&output).unwrap();
    fs::create_dir(&output).unwrap();
    assert_transcript_file_reason(&state, &job.id, FileUnavailable);
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE history_entries SET output_path=NULL WHERE id=?1",
            [&job.id],
        )
        .unwrap();
    assert_transcript_file_reason(&state, &job.id, FileUnavailable);
    assert_eq!(fs::read(media).unwrap(), b"retained synthetic video");
}

fn assert_transcript_file_reason(
    state: &AppState,
    id: &str,
    reason: HistoryTranscriptFileUnavailableReason,
) {
    let summary = get_history_details_from_db(&state.db, id)
        .unwrap()
        .unwrap()
        .transcript
        .unwrap();
    let content = get_history_transcript_from_db(&state.db, id)
        .unwrap()
        .unwrap();
    assert!(!summary.file_available);
    assert!(!content.file_available);
    assert_eq!(summary.file_unavailable_reason, Some(reason.clone()));
    assert_eq!(content.file_unavailable_reason, Some(reason));
}

#[test]
fn integration_transcript_file_reason_reports_media_only_for_missing_video_or_audio() {
    use HistoryTranscriptFileUnavailableReason::{FileUnavailable, MediaFileMissing};
    let root = TempRoot::new("transcript-media-reason");
    let state = state(&root);
    let job = job(&root, "video-transcript", false);
    let media = root.path("video.mp4");
    fs::write(&media, b"synthetic video").unwrap();
    completion::begin(&state.db, &job).unwrap();
    completion::complete(&state.db, &job, media.to_str(), None, &[], None).unwrap();
    crate::history::insert_transcription_in_db(&state.db, &job.id, "Saved speech", "text", "de")
        .unwrap();
    fs::remove_file(media).unwrap();
    assert_transcript_file_reason(&state, &job.id, MediaFileMissing);
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE history_entries SET medium=NULL WHERE id=?1",
            [&job.id],
        )
        .unwrap();
    assert_transcript_file_reason(&state, &job.id, FileUnavailable);
}

#[cfg(unix)]
#[test]
fn integration_transcript_file_reason_does_not_report_permission_denied_as_missing() {
    use std::os::unix::fs::PermissionsExt;
    assert_ne!(
        unsafe { libc::geteuid() },
        0,
        "permission fixture needs an unprivileged user"
    );
    struct RestorePermissions(std::path::PathBuf, fs::Permissions);
    impl Drop for RestorePermissions {
        fn drop(&mut self) {
            fs::set_permissions(&self.0, self.1.clone()).unwrap();
        }
    }
    let root = TempRoot::new("transcript-permission-reason");
    let state = state(&root);
    let job = job(&root, "permission-transcript", true);
    let directory = root.path("protected");
    fs::create_dir(&directory).unwrap();
    let output = directory.join("transcript.txt");
    fs::write(&output, "Readable saved text").unwrap();
    completion::begin(&state.db, &job).unwrap();
    completion::complete(&state.db, &job, output.to_str(), None, &[], Some("de")).unwrap();
    let restore = RestorePermissions(
        directory.clone(),
        fs::metadata(&directory).unwrap().permissions(),
    );
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o0)).unwrap();
    assert_eq!(
        fs::metadata(&output).unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
    assert_transcript_file_reason(
        &state,
        &job.id,
        HistoryTranscriptFileUnavailableReason::FileUnavailable,
    );
    drop(restore);
    assert_eq!(fs::read_to_string(output).unwrap(), "Readable saved text");
}

#[test]
fn integration_completion_keeps_known_platform_sources_and_unknown_domain_fallbacks() {
    let root = TempRoot::new("completion-platform-source");
    let state = state(&root);
    state.db.lock().unwrap().execute("INSERT INTO history_entries(id,url,source,platform,created_at) VALUES('legacy-reddit','https://redd.it/old','redd','reddit',1)", []).unwrap();
    for (index, (url, source, platform)) in [
        ("https://redd.it/124pp33", "reddit", Some("reddit")),
        (
            "https://www.redditmedia.com/mediaembed/124pp33",
            "reddit",
            Some("reddit"),
        ),
        (
            "https://preview.redditmedia.com/clip.mp4",
            "reddit",
            Some("reddit"),
        ),
        (
            "https://REDDITMEDIA.COM./clip.mp4",
            "reddit",
            Some("reddit"),
        ),
        ("https://youtu.be/abc123", "youtube", Some("youtube")),
        ("https://fb.watch/abc123", "facebook", Some("facebook")),
        (
            "https://instagr.am/p/abc123",
            "instagram",
            Some("instagram"),
        ),
        ("https://twitter.com/creator/status/123", "x", Some("x")),
        ("https://lnkd.in/abc123", "linkedin", None),
        ("https://t.co/abc123", "x", None),
        ("https://video.example.co.uk/watch/123", "example", None),
        ("https://redditmedia.com.evil.example/clip", "evil", None),
        ("https://notredditmedia.com/clip", "notredditmedia", None),
    ]
    .into_iter()
    .enumerate()
    {
        let mut job = job(&root, &format!("platform-source-{index}"), false);
        job.url = url.into();
        let output = root.path(format!("clip-{index}.mp4"));
        fs::write(&output, format!("synthetic media {index}")).unwrap();
        completion::begin(&state.db, &job).unwrap();
        completion::complete(&state.db, &job, output.to_str(), None, &[], None).unwrap();
        let saved = get_history_details_from_db(&state.db, &job.id)
            .unwrap()
            .unwrap();
        assert_eq!(saved.entry.source.as_deref(), Some(source), "{url}");
        assert_eq!(saved.entry.platform.as_deref(), platform, "{url}");
        assert_eq!(saved.entry.url.as_deref(), Some(url));
    }
    let legacy = get_history_details_from_db(&state.db, "legacy-reddit")
        .unwrap()
        .unwrap();
    assert_eq!(legacy.entry.source.as_deref(), Some("redd"));
}

#[test]
fn integration_media_output_fallback_streams_probes_and_commits_the_medium_without_a_path_line() {
    let root = TempRoot::new("media-output-fallback-streaming");
    let state = state(&root);
    let job = job(&root, "fallback-download", false);
    let media = root.path("Grüße 🌲 clip.mp4");
    let fake = FakeProcess::new("success-without-path");
    let mut command = fake.command();
    let executable = command.get_program().to_string_lossy().into_owned();
    command.arg("--output").arg(&media);
    let mut output_paths = Vec::new();
    completion::begin(&state.db, &job).unwrap();
    let status = crate::process::run_command_streaming(
        command,
        &state.processes,
        |line| {
            if let Some(path) = crate::yt_dlp::parse_yt_dlp_filepath(line) {
                output_paths.push(path);
            }
        },
        |_| {},
    )
    .unwrap();
    assert!(status.success());
    assert!(output_paths.is_empty());
    let output = select_existing_output_path(&output_paths).or_else(|| {
        resolve_existing_output_path_fallback(
            &state,
            &job,
            &executable,
            None,
            media.to_str().unwrap(),
        )
    });
    assert_eq!(output.as_deref(), media.to_str());
    completion::output_ready(&state.db, &job, output.as_deref()).unwrap();
    completion::complete(&state.db, &job, output.as_deref(), None, &[], None).unwrap();
    let details = get_history_details_from_db(&state.db, &job.id)
        .unwrap()
        .unwrap();
    assert_eq!(details.entry.output_path, output);
    assert_eq!(details.entry.medium.as_deref(), Some("video"));
    assert_eq!(
        details.entry.sha256.as_deref(),
        Some(crate::hashing::sha256_hex(b"PineFetch synthetic media\n").as_str())
    );
    assert!(details.output_file_available);
    assert_eq!(
        fs::read(media.with_extension("txt")).unwrap(),
        b"Existing transcript preserved\n"
    );
    assert_eq!(
        fs::read(media.with_extension("srt")).unwrap(),
        b"Existing subtitles preserved\n"
    );
    let receipt: String = state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT state FROM job_completions WHERE job_id=?1",
            [&job.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(receipt, "complete");
    assert!(state.processes.current_child.lock().unwrap().is_none());
    assert!(state.processes.utility_children.lock().unwrap().is_empty());
}

#[test]
fn integration_media_output_fallback_prefers_expected_media_and_rejects_sidecars() {
    let root = TempRoot::new("media-output-fallback-sidecars");
    let job = job(&root, "fallback-sidecars", false);
    let media = root.path("clip.mp4");
    let neighbour = root.path("clip.webm");
    fs::write(&media, b"expected media").unwrap();
    fs::write(&neighbour, b"larger neighbouring media").unwrap();
    for extension in ["txt", "srt", "vtt", "json", "jpg", "part"] {
        fs::write(media.with_extension(extension), vec![b'x'; 65536]).unwrap();
    }
    let select = || select_existing_output_fallback(media.to_str().unwrap(), &job);
    assert_eq!(select().as_deref(), media.to_str());
    fs::remove_file(&media).unwrap();
    assert_eq!(select().as_deref(), neighbour.to_str());
    fs::remove_file(&neighbour).unwrap();
    assert!(select().is_none());
    fs::create_dir(&media).unwrap();
    assert!(select().is_none());
}

#[test]
fn integration_media_output_fallback_preserves_audio_and_timestamp_cut_priorities() {
    for format in ["mp3", "opus"] {
        let root = TempRoot::new("media-output-fallback-audio-cut");
        let mut job = job(&root, "fallback-audio-cut", false);
        job.extract_audio = true;
        job.audio_format = Some(format.into());
        job.cut_start_time = Some(42.5);
        let original = root.path("clip.webm");
        let audio = original.with_extension(format);
        let audio_cut = build_timestamp_cut_output_path(&audio, 42.5).unwrap();
        let original_cut = build_timestamp_cut_output_path(&original, 42.5).unwrap();
        for path in [&original, &audio, &audio_cut, &original_cut] {
            fs::write(path, b"synthetic media").unwrap();
        }
        fs::write(original.with_extension("txt"), b"saved transcript").unwrap();
        let select = || select_existing_output_fallback(original.to_str().unwrap(), &job);
        assert_eq!(select().as_deref(), audio.to_str());
        fs::remove_file(&audio).unwrap();
        assert_eq!(select().as_deref(), original.to_str());
        fs::remove_file(&original).unwrap();
        assert_eq!(select().as_deref(), audio_cut.to_str());
        fs::remove_file(&audio_cut).unwrap();
        assert_eq!(select().as_deref(), original_cut.to_str());
        fs::remove_file(&original_cut).unwrap();
        assert!(select().is_none());
    }
}

#[test]
fn integration_media_output_fallback_uses_only_related_media_format_parts() {
    let root = TempRoot::new("media-output-fallback-parts");
    let job = job(&root, "fallback-parts", false);
    let expected = root.path("clip.webm");
    let audio = root.path("clip.f251.webm");
    let video = root.path("clip.f398.MP4");
    fs::write(&audio, b"audio").unwrap();
    fs::write(&video, b"larger video").unwrap();
    for name in [
        "clip.f398.txt",
        "clip.fnote.txt",
        "clip.fnote.mp4",
        "clip.fnote.f398.mp4",
        "clip.f399.srt",
        "clip.f400.mp4.part",
        "another.mp4",
    ] {
        fs::write(root.path(name), vec![b'x'; 65536]).unwrap();
    }
    fs::create_dir(root.path("clip.mp4")).unwrap();
    let select = || select_existing_output_fallback(expected.to_str().unwrap(), &job);
    assert_eq!(select().as_deref(), video.to_str());
    fs::remove_file(&video).unwrap();
    assert_eq!(select().as_deref(), audio.to_str());
    fs::remove_file(&audio).unwrap();
    assert!(select().is_none());
}

#[test]
fn integration_media_output_fallback_keeps_explicit_uncommon_formats() {
    let root = TempRoot::new("media-output-fallback-uncommon");
    let job = job(&root, "fallback-uncommon", false);
    let expected = root.path("clip.uncommon-media");
    fs::write(&expected, b"explicit expected media").unwrap();
    fs::write(root.path("clip.mp4"), b"neighbouring media").unwrap();
    fs::write(root.path("clip.txt"), b"neighbouring transcript").unwrap();
    assert_eq!(
        select_existing_output_fallback(expected.to_str().unwrap(), &job).as_deref(),
        expected.to_str()
    );
}

#[test]
fn integration_a_successful_process_without_a_required_output_cannot_commit_completion() {
    let root = TempRoot::new("completion-no-output");
    let state = state(&root);
    let job = job(&root, "no-output", false);
    completion::begin(&state.db, &job).unwrap();
    failed_completion_is_an_error(
        &job,
        None,
        completion::complete(&state.db, &job, None, None, &[], None),
    );
    assert_uncommitted(&state.db.lock().unwrap(), &job.id, "processing");
}

#[test]
fn integration_a_directory_in_place_of_the_required_output_is_preserved_and_rejected() {
    let root = TempRoot::new("completion-directory");
    let state = state(&root);
    let job = job(&root, "directory-output", false);
    let output = root.path("Grüße 🌲 supposed media.mp4");
    fs::create_dir(&output).unwrap();
    let unrelated = output.join("existing-file.txt");
    fs::write(&unrelated, "existing synthetic data").unwrap();
    completion::begin(&state.db, &job).unwrap();
    failed_completion_is_an_error(
        &job,
        output.to_str(),
        completion::complete(&state.db, &job, output.to_str(), None, &[], None),
    );
    assert_uncommitted(&state.db.lock().unwrap(), &job.id, "processing");
    assert_eq!(
        fs::read_to_string(unrelated).unwrap(),
        "existing synthetic data"
    );
}

#[test]
fn integration_output_disappearing_after_its_receipt_is_not_successful_and_can_retry_after_reopen()
{
    let root = TempRoot::new("completion-disappeared");
    let initial = state(&root);
    let job = job(&root, "disappeared-output", false);
    let output = root.path("Grüße 🌲 media file.mp4");
    fs::write(&output, b"synthetic media").unwrap();
    completion::begin(&initial.db, &job).unwrap();
    completion::output_ready(&initial.db, &job, output.to_str()).unwrap();
    fs::remove_file(&output).unwrap();
    failed_completion_is_an_error(
        &job,
        output.to_str(),
        completion::complete(&initial.db, &job, output.to_str(), None, &[], None),
    );
    assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
    drop(initial);

    let reopened = state(&root);
    assert_uncommitted(&reopened.db.lock().unwrap(), &job.id, "output_ready");
    fs::write(&output, b"synthetic media").unwrap();
    completion::complete(&reopened.db, &job, output.to_str(), None, &[], None).unwrap();
    assert_eq!(
        list_history_page_from_db(&reopened.db, 25, 0)
            .unwrap()
            .entries
            .len(),
        1
    );
}

#[test]
fn integration_requested_optional_captions_and_thumbnail_can_be_absent_without_failing_the_media() {
    let root = TempRoot::new("completion-optional-metadata");
    let state = state(&root);
    let mut job = job(&root, "optional-absent", false);
    job.save_captions = true;
    job.save_thumbnails = true;
    let output = root.path("Grüße 🌲 media.mp4");
    fs::write(&output, b"synthetic media").unwrap();
    completion::begin(&state.db, &job).unwrap();
    let result = completion::complete(&state.db, &job, output.to_str(), None, &[], None);
    let mut event = DownloadStateEvent {
        id: job.id.clone(),
        state: DownloadState::Success,
        exit_code: Some(0),
        error: None,
        output_path: Some(output.to_str().unwrap().into()),
    };
    event.apply_result(result);
    assert_eq!(event.state, DownloadState::Success);
    assert!(event.error.is_none());
    let details = get_history_details_from_db(&state.db, &job.id)
        .unwrap()
        .unwrap();
    assert!(details.output_file_available);
    assert!(details.entry.thumbnail.is_none());
    assert!(details.captions.is_empty());
    assert!(details.transcript.is_none());
    assert_eq!(fs::read(output).unwrap(), b"synthetic media");
}

#[test]
fn integration_produced_captions_must_remain_readable_unchanged_and_attached_to_existing_media() {
    for failure in [
        "missing-caption",
        "caption-is-directory",
        "changed-caption",
        "invalid-utf8-caption",
        "missing-caption-media",
    ] {
        let root = TempRoot::new(failure);
        let initial = state(&root);
        let job = job(&root, "produced-caption", false);
        let output = root.path("primary media.mp4");
        let media = root.path("Grüße 🌲 caption media.mp4");
        let sidecar = root.path("Grüße 🌲 caption media.caption.txt");
        fs::write(&output, b"primary synthetic media").unwrap();
        fs::write(&media, b"caption synthetic media").unwrap();
        fs::write(&sidecar, "Caption Grüße 🌲\nSecond line").unwrap();
        let caption = SavedCaption {
            media_path: media.to_str().unwrap().into(),
            caption_path: Some(sidecar.to_str().unwrap().into()),
            text: "Caption Grüße 🌲\nSecond line".into(),
        };
        completion::begin(&initial.db, &job).unwrap();
        match failure {
            "missing-caption" => fs::remove_file(&sidecar).unwrap(),
            "caption-is-directory" => {
                fs::remove_file(&sidecar).unwrap();
                fs::create_dir(&sidecar).unwrap();
            }
            "changed-caption" => fs::write(&sidecar, "changed after processing").unwrap(),
            "invalid-utf8-caption" => fs::write(&sidecar, [0xff, 0xfe]).unwrap(),
            "missing-caption-media" => fs::remove_file(&media).unwrap(),
            _ => unreachable!(),
        }
        failed_completion_is_an_error(
            &job,
            output.to_str(),
            completion::complete(
                &initial.db,
                &job,
                output.to_str(),
                None,
                std::slice::from_ref(&caption),
                None,
            ),
        );
        assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
        assert_eq!(fs::read(&output).unwrap(), b"primary synthetic media");
        drop(initial);

        let reopened = state(&root);
        assert_uncommitted(&reopened.db.lock().unwrap(), &job.id, "output_ready");
        if sidecar.is_dir() {
            fs::remove_dir(&sidecar).unwrap();
        }
        fs::write(&sidecar, &caption.text).unwrap();
        fs::write(&media, b"caption synthetic media").unwrap();
        completion::complete(
            &reopened.db,
            &job,
            output.to_str(),
            None,
            std::slice::from_ref(&caption),
            None,
        )
        .unwrap();
        let saved = get_history_caption_from_db(&reopened.db, &job.id, &caption.media_path)
            .unwrap()
            .unwrap();
        assert_eq!(saved.text, caption.text);
        assert!(saved.file_available);
    }
}

fn subtitle_completion_fixture(
    root: &TempRoot,
) -> (
    std::path::PathBuf,
    SavedCaption,
    [crate::subtitles::SavedSubtitle; 2],
) {
    let output = root.path("speech.txt");
    fs::write(&output, "Saved transcript Grüße 🌲").unwrap();
    let media = root.path("media.mp4");
    fs::write(&media, b"caption synthetic media").unwrap();
    let caption = crate::download::prepare_saved_caption(&media, "Saved caption 🌲", true).unwrap();
    let tracks = [
        (
            "de",
            "vtt",
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nGrüße 🌲\n",
        ),
        (
            "en",
            "srt",
            "1\n00:00:01,000 --> 00:00:02,000\nSaved words\n",
        ),
    ]
    .map(|(language, format, text)| {
        let path = root.path(format!("media.{language}.{format}"));
        fs::write(&path, text).unwrap();
        crate::subtitles::SavedSubtitle {
            path: path.to_string_lossy().into_owned(),
            language: language.into(),
            format: format.into(),
            text: text.into(),
            source_start_seconds: 42.5,
        }
    });
    (output, caption, tracks)
}

fn complete_with_subtitles(
    state: &AppState,
    job: &DownloadJob,
    output: &std::path::Path,
    caption: &SavedCaption,
    tracks: &[crate::subtitles::SavedSubtitle],
) -> Result<(), String> {
    completion::complete_files_with_hook(
        &state.db,
        job,
        completion::CompletionFiles {
            path: output.to_str(),
            retained_media_path: None,
            info: None,
            captions: std::slice::from_ref(caption),
            subtitles: tracks,
            language: Some("de"),
            transcript_segments: &[],
        },
        |_| Ok(()),
    )
}

#[test]
fn integration_produced_subtitles_are_rechecked_before_completion_and_retry_after_repair() {
    for failure in ["missing", "directory", "changed", "invalid-utf8"] {
        let root = TempRoot::new("completion-subtitle-source");
        let initial = state(&root);
        let mut job = job(&root, "produced-subtitles", true);
        job.save_creator_subtitles = true;
        let (output, caption, tracks) = subtitle_completion_fixture(&root);
        let failed = std::path::Path::new(&tracks[1].path);
        completion::begin(&initial.db, &job).unwrap();
        match failure {
            "missing" => fs::remove_file(failed).unwrap(),
            "directory" => {
                fs::remove_file(failed).unwrap();
                fs::create_dir(failed).unwrap();
            }
            "changed" => fs::write(failed, "Changed after extraction").unwrap(),
            "invalid-utf8" => fs::write(failed, [0xff, 0xfe]).unwrap(),
            _ => unreachable!(),
        }
        let result = complete_with_subtitles(&initial, &job, &output, &caption, &tracks);
        assert!(
            result.as_ref().unwrap_err().contains("preserved"),
            "{failure}"
        );
        failed_completion_is_an_error(&job, output.to_str(), result);
        assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
        assert_eq!(
            fs::read_to_string(&output).unwrap(),
            "Saved transcript Grüße 🌲"
        );
        assert_eq!(fs::read_to_string(&tracks[0].path).unwrap(), tracks[0].text);
        assert_eq!(
            fs::read_to_string(caption.caption_path.as_ref().unwrap()).unwrap(),
            caption.text
        );
        drop(initial);

        let reopened = state(&root);
        assert_uncommitted(&reopened.db.lock().unwrap(), &job.id, "output_ready");
        if failed.is_dir() {
            fs::remove_dir(failed).unwrap();
        }
        fs::write(failed, &tracks[1].text).unwrap();
        complete_with_subtitles(&reopened, &job, &output, &caption, &tracks).unwrap();
        let details = get_history_details_from_db(&reopened.db, &job.id)
            .unwrap()
            .unwrap();
        assert_eq!(details.subtitles.len(), 2);
        assert_eq!(details.captions.len(), 1);
        assert!(details.transcript.is_some());
        for track in &tracks {
            let stored =
                crate::subtitles::content(&reopened.db.lock().unwrap(), &job.id, &track.path)
                    .unwrap()
                    .unwrap();
            assert_eq!(stored.text, track.text);
            assert_eq!(stored.summary.source_start_seconds, 42.5);
            assert!(stored.summary.file_available);
        }
    }
}

#[test]
fn integration_subtitle_insert_failure_rolls_back_all_completion_rows_and_retries_after_reopen() {
    let root = TempRoot::new("completion-subtitle-sql");
    let initial = state(&root);
    let mut job = job(&root, "subtitle-insert-failure", true);
    job.save_creator_subtitles = true;
    let (output, caption, tracks) = subtitle_completion_fixture(&root);
    completion::begin(&initial.db, &job).unwrap();
    // Fail on the second track, after History, Transcript, Caption and the first
    // subtitle have been inserted into the real completion transaction.
    initial
        .db
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_second_subtitle BEFORE INSERT ON history_subtitles
         WHEN NEW.language='en'
         BEGIN SELECT RAISE(ABORT,'synthetic subtitle insert failure'); END;",
        )
        .unwrap();
    let result = complete_with_subtitles(&initial, &job, &output, &caption, &tracks);
    assert!(result
        .as_ref()
        .unwrap_err()
        .contains("synthetic subtitle insert failure"));
    failed_completion_is_an_error(&job, output.to_str(), result);
    assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
    assert_eq!(
        fs::read_to_string(&output).unwrap(),
        "Saved transcript Grüße 🌲"
    );
    assert_eq!(
        fs::read_to_string(caption.caption_path.as_ref().unwrap()).unwrap(),
        caption.text
    );
    for track in &tracks {
        assert_eq!(fs::read_to_string(&track.path).unwrap(), track.text);
    }
    initial
        .db
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_second_subtitle")
        .unwrap();
    drop(initial);

    let reopened = state(&root);
    assert_uncommitted(&reopened.db.lock().unwrap(), &job.id, "output_ready");
    complete_with_subtitles(&reopened, &job, &output, &caption, &tracks).unwrap();
    complete_with_subtitles(&reopened, &job, &output, &caption, &tracks).unwrap();
    drop(reopened);
    let durable = state(&root);
    let details = get_history_details_from_db(&durable.db, &job.id)
        .unwrap()
        .unwrap();
    assert_eq!(details.subtitles.len(), 2);
    assert_eq!(details.captions.len(), 1);
    assert_eq!(
        get_history_transcript_from_db(&durable.db, &job.id)
            .unwrap()
            .unwrap()
            .text,
        "Saved transcript Grüße 🌲"
    );
    let counts: (i64, i64, i64, i64, String) = durable
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT (SELECT COUNT(*) FROM history_entries), (SELECT COUNT(*) FROM transcriptions),
         (SELECT COUNT(*) FROM captions), (SELECT COUNT(*) FROM history_subtitles),
         state FROM job_completions WHERE job_id=?1",
            [&job.id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(counts, (1, 1, 1, 2, "complete".into()));
    for track in &tracks {
        let stored = crate::subtitles::content(&durable.db.lock().unwrap(), &job.id, &track.path)
            .unwrap()
            .unwrap();
        assert_eq!(stored.text, track.text);
        assert_eq!(stored.summary.language, track.language);
        assert_eq!(stored.summary.format, track.format);
        assert_eq!(stored.summary.source_start_seconds, 42.5);
        assert!(stored.summary.file_available);
    }
}

#[test]
fn integration_an_unreadable_required_transcript_preserves_the_output_and_can_retry_after_repair() {
    let root = TempRoot::new("completion-invalid-transcript");
    let initial = state(&root);
    let job = job(&root, "invalid-transcript", true);
    let output = root.path("Grüße 🌲 transcript.txt");
    fs::write(&output, [0xff, 0xfe]).unwrap();
    completion::begin(&initial.db, &job).unwrap();
    let result = completion::complete(&initial.db, &job, output.to_str(), None, &[], Some("de"));
    assert!(result.as_ref().unwrap_err().contains("transcript"));
    failed_completion_is_an_error(&job, output.to_str(), result);
    assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
    assert_eq!(fs::read(&output).unwrap(), [0xff, 0xfe]);
    drop(initial);

    let reopened = state(&root);
    assert_uncommitted(&reopened.db.lock().unwrap(), &job.id, "output_ready");
    fs::write(&output, "Transcript Grüße 🌲\nSecond line").unwrap();
    completion::complete(&reopened.db, &job, output.to_str(), None, &[], Some("DE")).unwrap();
    let saved = get_history_transcript_from_db(&reopened.db, &job.id)
        .unwrap()
        .unwrap();
    assert_eq!(saved.text, "Transcript Grüße 🌲\nSecond line");
    assert_eq!(saved.language.as_deref(), Some("de"));
    assert!(saved.file_available);
}

#[test]
fn integration_failed_config_write_keeps_cached_and_persisted_settings_and_allows_retry_after_reopen(
) {
    let root = TempRoot::new("config-write-failed");
    let initial = state(&root);
    update_config(&initial.config, |config| {
        config.last_download_url = Some("https://example.com/preserved".into());
        config.selected_preset_key = Some("audio_mp3".into());
    })
    .unwrap();
    let before = serde_json::to_value(initial.config.lock().unwrap().clone()).unwrap();
    initial
        .db
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_config BEFORE UPDATE ON app_config
         BEGIN SELECT RAISE(ABORT,'synthetic config write failure'); END;",
        )
        .unwrap();
    let result = update_config(&initial.config, |config| {
        config.save_captions = true;
        config.notifications_enabled = true;
    });
    assert!(result.unwrap_err().contains("Config write"));
    assert_eq!(
        serde_json::to_value(initial.config.lock().unwrap().clone()).unwrap(),
        before
    );
    assert_eq!(
        serde_json::to_value(load_config_from_db(&initial.db.lock().unwrap()).unwrap()).unwrap(),
        before
    );
    // Remove our fault injection before the production schema validator reopens it.
    initial
        .db
        .lock()
        .unwrap()
        .execute_batch("DROP TRIGGER fail_config")
        .unwrap();
    drop(initial);

    let reopened = state(&root);
    assert_eq!(
        serde_json::to_value(reopened.config.lock().unwrap().clone()).unwrap(),
        before
    );
    let updated = update_config(&reopened.config, |config| config.save_captions = true).unwrap();
    assert!(updated.save_captions);
    assert_eq!(updated.selected_preset_key.as_deref(), Some("audio_mp3"));
    assert_eq!(
        updated.last_download_url.as_deref(),
        Some("https://example.com/preserved")
    );
    assert_eq!(
        serde_json::to_value(load_config_from_db(&reopened.db.lock().unwrap()).unwrap()).unwrap(),
        serde_json::to_value(updated).unwrap()
    );
}

#[test]
fn integration_corrupted_saved_config_returns_an_error_without_overwriting_it_or_the_cached_config()
{
    let root = TempRoot::new("corrupt-saved-config");
    let initial = state(&root);
    let before = serde_json::to_value(initial.config.lock().unwrap().clone()).unwrap();
    initial
        .db
        .lock()
        .unwrap()
        .execute(
            "UPDATE app_config SET save_captions=?1 WHERE id=1",
            [vec![0xff, 0xfe]],
        )
        .unwrap();
    assert!(load_config_from_db(&initial.db.lock().unwrap())
        .unwrap_err()
        .contains("Config read"));
    assert!(
        update_config(&initial.config, |config| config.notifications_enabled =
            true)
        .unwrap_err()
        .contains("Config read")
    );
    assert_eq!(
        serde_json::to_value(initial.config.lock().unwrap().clone()).unwrap(),
        before
    );
    drop(initial);

    let reopened = database::open(&root.path("pinefetch.sqlite3")).unwrap();
    assert!(load_config_from_db(&reopened).is_err());
    let stored: Vec<u8> = reopened
        .query_row(
            "SELECT save_captions FROM app_config WHERE id=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stored, [0xff, 0xfe]);
    reopened
        .execute("UPDATE app_config SET save_captions=0 WHERE id=1", [])
        .unwrap();
    let repaired = AppState::new(load_config_from_db(&reopened).unwrap(), reopened);
    assert!(
        update_config(&repaired.config, |config| config.notifications_enabled =
            true)
        .unwrap()
        .notifications_enabled
    );
}

#[test]
fn integration_corrupted_saved_caption_and_transcript_return_controlled_errors_without_mutating_history(
) {
    let root = TempRoot::new("corrupt-saved-content");
    let initial = state(&root);
    let job = job(&root, "saved-content", true);
    let output = root.path("Grüße 🌲 transcript.txt");
    let media = root.path("Grüße 🌲 media.mp4");
    let sidecar = root.path("Grüße 🌲 media.caption.txt");
    fs::write(&output, "Synthetic transcript").unwrap();
    fs::write(&media, b"synthetic media").unwrap();
    fs::write(&sidecar, "Synthetic caption").unwrap();
    let caption = SavedCaption {
        media_path: media.to_str().unwrap().into(),
        caption_path: Some(sidecar.to_str().unwrap().into()),
        text: "Synthetic caption".into(),
    };
    completion::begin(&initial.db, &job).unwrap();
    completion::complete(
        &initial.db,
        &job,
        output.to_str(),
        None,
        std::slice::from_ref(&caption),
        Some("de"),
    )
    .unwrap();
    initial
        .db
        .lock()
        .unwrap()
        .execute_batch("UPDATE captions SET text=x'fffe'; UPDATE transcriptions SET text=x'fffe';")
        .unwrap();
    for _ in 0..2 {
        assert!(
            get_history_caption_from_db(&initial.db, &job.id, &caption.media_path)
                .unwrap_err()
                .contains("Caption read")
        );
        assert!(get_history_transcript_from_db(&initial.db, &job.id)
            .unwrap_err()
            .contains("Transcript read"));
    }
    assert_eq!(
        list_history_page_from_db(&initial.db, 25, 0)
            .unwrap()
            .entries
            .len(),
        1
    );
    drop(initial);

    let reopened = state(&root);
    let conn = reopened.db.lock().unwrap();
    let blobs: (Vec<u8>, Vec<u8>) = conn
        .query_row(
            "SELECT c.text,t.text FROM captions c JOIN transcriptions t
             ON t.history_entry_id=c.history_entry_id WHERE c.history_entry_id=?1",
            [&job.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(blobs, (vec![0xff, 0xfe], vec![0xff, 0xfe]));
    conn.execute("UPDATE captions SET text=?1", [&caption.text])
        .unwrap();
    conn.execute(
        "UPDATE transcriptions SET text=?1",
        ["Synthetic transcript"],
    )
    .unwrap();
    drop(conn);
    assert_eq!(
        get_history_caption_from_db(&reopened.db, &job.id, &caption.media_path)
            .unwrap()
            .unwrap()
            .text,
        caption.text
    );
    assert_eq!(
        get_history_transcript_from_db(&reopened.db, &job.id)
            .unwrap()
            .unwrap()
            .text,
        "Synthetic transcript"
    );
    assert_eq!(fs::read_to_string(output).unwrap(), "Synthetic transcript");
    assert_eq!(fs::read_to_string(sidecar).unwrap(), "Synthetic caption");
    let complete: String = reopened
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT state FROM job_completions WHERE job_id=?1",
            params![job.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(complete, "complete");
}

#[test]
fn integration_captions_persist_without_txt_export_and_survive_reopening() {
    for save_file in [false, true] {
        let root = TempRoot::new("optional-caption-file");
        let initial = state(&root);
        let mut job = job(&root, "caption-export", false);
        job.save_captions = save_file;
        let media = root.path("Grüße 🌲 media.mp4");
        let text = "Caption Grüße 🌲\nSecond line";
        fs::write(&media, b"synthetic media").unwrap();
        let caption =
            crate::download::prepare_saved_caption(&media, text, job.save_captions).unwrap();
        assert_eq!(caption.caption_path.is_some(), save_file);
        assert_eq!(media.with_extension("caption.txt").exists(), save_file);
        if let Some(path) = &caption.caption_path {
            assert_eq!(fs::read_to_string(path).unwrap(), text);
        }
        completion::begin(&initial.db, &job).unwrap();
        // Text is part of the same atomic completion, also when no sidecar exists.
        initial.db.lock().unwrap().execute_batch("CREATE TRIGGER fail_caption BEFORE INSERT ON captions BEGIN SELECT RAISE(ABORT,'synthetic caption failure'); END;").unwrap();
        assert!(completion::complete(
            &initial.db,
            &job,
            media.to_str(),
            None,
            std::slice::from_ref(&caption),
            None
        )
        .is_err());
        assert_uncommitted(&initial.db.lock().unwrap(), &job.id, "output_ready");
        initial
            .db
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_caption")
            .unwrap();
        for _ in 0..2 {
            completion::complete(
                &initial.db,
                &job,
                media.to_str(),
                None,
                std::slice::from_ref(&caption),
                None,
            )
            .unwrap();
        }
        drop(initial);
        let reopened = state(&root);
        let details = get_history_details_from_db(&reopened.db, &job.id)
            .unwrap()
            .unwrap();
        assert_eq!(details.captions.len(), 1);
        assert_eq!(details.captions[0].caption_path, caption.caption_path);
        let content = get_history_caption_from_db(&reopened.db, &job.id, media.to_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(content.text, text);
        assert_eq!(content.file_available, save_file);
        assert_eq!(
            content.sha256.as_deref(),
            Some(crate::hashing::sha256_hex(text.as_bytes()).as_str())
        );
        fs::remove_file(media).unwrap();
        assert_eq!(
            get_history_caption_from_db(&reopened.db, &job.id, &caption.media_path)
                .unwrap()
                .unwrap()
                .text,
            text
        );
    }
}
