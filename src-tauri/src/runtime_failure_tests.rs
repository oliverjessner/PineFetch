//! Runtime lookup failures use explicit search paths, never the developer's PATH.
use crate::download_rules::{prepare_download_job, request_from_preset, DownloadOptions};
use crate::models::AppConfig;
use crate::presets::download_preset_for_key;
use crate::process::ProcessState;
use crate::runtime::{
    ffmpeg_tool_is_usable, ffmpeg_tool_name, ffprobe_tool_name, normalize_ffmpeg_location,
    resolve_output_dir, resolve_yt_dlp_in_paths,
};
use crate::test_support::{FakeProcess, TempRoot, TEST_TIMEOUT};
use crate::yt_dlp::build_download_args;
use std::fs;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

fn version_tool(fake: &FakeProcess, root: &TempRoot, name: &str, mode: &str) -> PathBuf {
    let path = root.path(name);
    fs::copy(fake.command().get_program(), &path).unwrap();
    fs::write(path.with_extension("probe-mode"), mode).unwrap();
    path
}

fn utility_probe(state: &ProcessState) -> Arc<Mutex<std::process::Child>> {
    let deadline = Instant::now() + TEST_TIMEOUT;
    loop {
        if let Some(child) = state.utility_children.lock().unwrap().first().cloned() {
            return child;
        }
        assert!(
            Instant::now() < deadline,
            "version probe was not registered"
        );
        std::thread::yield_now();
    }
}

#[test]
fn integration_ffmpeg_version_probes_bound_hangs_and_reap_the_registered_child() {
    let root = TempRoot::new("ffmpeg-version-timeout");
    let fake = FakeProcess::new("success");
    let path = version_tool(&fake, &root, ffmpeg_tool_name(), "hang");
    let processes = Arc::new(ProcessState::default());
    let worker_processes = processes.clone();
    let (sender, receiver) = mpsc::channel();
    let started = Instant::now();
    let worker = std::thread::spawn(move || {
        sender
            .send(ffmpeg_tool_is_usable(&path, None, &worker_processes))
            .unwrap();
    });
    let child = utility_probe(&processes);
    assert!(!receiver.recv_timeout(TEST_TIMEOUT).unwrap());
    worker.join().unwrap();
    assert!(started.elapsed() >= Duration::from_secs(2));
    assert!(started.elapsed() < TEST_TIMEOUT);
    assert!(child.lock().unwrap().try_wait().unwrap().is_some());
    assert!(processes.utility_children.lock().unwrap().is_empty());
    assert!(processes.current_child.lock().unwrap().is_none());
}

#[test]
fn integration_ffmpeg_version_probes_preserve_normal_exit_and_directory_validation() {
    let root = TempRoot::new("ffmpeg-version-results");
    let fake = FakeProcess::new("success");
    let ffmpeg = version_tool(&fake, &root, ffmpeg_tool_name(), "success");
    let ffprobe = version_tool(&fake, &root, ffprobe_tool_name(), "error");
    let processes = ProcessState::default();
    assert!(ffmpeg_tool_is_usable(&ffmpeg, None, &processes));
    assert!(!ffmpeg_tool_is_usable(&ffprobe, None, &processes));
    assert!(normalize_ffmpeg_location(root.root(), None, &processes).is_none());
    fs::write(ffprobe.with_extension("probe-mode"), "success").unwrap();
    assert_eq!(
        normalize_ffmpeg_location(root.root(), None, &processes).as_deref(),
        root.root().to_str()
    );
    assert_eq!(
        normalize_ffmpeg_location(&ffmpeg, None, &processes).as_deref(),
        root.root().to_str()
    );
    fs::write(ffprobe.with_extension("probe-mode"), "huge").unwrap();
    assert!(!ffmpeg_tool_is_usable(&ffprobe, None, &processes));
    fs::remove_file(ffprobe).unwrap();
    assert!(normalize_ffmpeg_location(root.root(), None, &processes).is_none());
    assert!(processes.utility_children.lock().unwrap().is_empty());
}

#[test]
fn integration_ffmpeg_version_probes_follow_job_cancellation_and_global_shutdown() {
    let root = TempRoot::new("ffmpeg-version-cancel");
    let fake = FakeProcess::new("success");
    let path = version_tool(&fake, &root, ffmpeg_tool_name(), "hang");
    for shutdown in [false, true] {
        let state = Arc::new(crate::state::AppState::new(
            AppConfig::default(),
            rusqlite::Connection::open_in_memory().unwrap(),
        ));
        let job_processes = Arc::new(ProcessState::default());
        let active = if shutdown {
            &job_processes
        } else {
            &state.processes
        };
        *active.current_job_id.lock().unwrap() = Some("version-job".into());
        let worker_state = state.clone();
        let worker_job = job_processes.clone();
        let path = path.clone();
        let (sender, receiver) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let active = if shutdown {
                &worker_job
            } else {
                &worker_state.processes
            };
            sender
                .send(ffmpeg_tool_is_usable(
                    &path,
                    Some(active),
                    &worker_state.processes,
                ))
                .unwrap();
        });
        let child = utility_probe(&state.processes);
        assert!(Arc::ptr_eq(
            active.current_child.lock().unwrap().as_ref().unwrap(),
            &child
        ));
        if shutdown {
            assert!(state.processes.current_child.lock().unwrap().is_none());
        }
        let stopped = Instant::now();
        if shutdown {
            crate::worker::stop_active_download_on_exit(&state);
        } else {
            crate::worker::request_active_job_cancellation(active, "version-job").unwrap();
            assert!(!state
                .processes
                .shutting_down
                .load(std::sync::atomic::Ordering::SeqCst));
        }
        assert!(!receiver.recv_timeout(Duration::from_secs(2)).unwrap());
        worker.join().unwrap();
        assert!(stopped.elapsed() < Duration::from_secs(2));
        assert!(child.lock().unwrap().try_wait().unwrap().is_some());
        assert!(active.current_child.lock().unwrap().is_none());
        assert!(state.processes.utility_children.lock().unwrap().is_empty());
        let fallback = version_tool(&fake, &root, &format!("fallback-{shutdown}"), "success");
        assert!(!ffmpeg_tool_is_usable(
            &fallback,
            Some(active),
            &state.processes
        ));
        assert!(!fallback.with_extension("probe-ran").exists());
    }
}

#[test]
fn integration_ffmpeg_version_probes_keep_unrelated_utilities_and_new_jobs_available() {
    use std::sync::atomic::Ordering;
    let root = TempRoot::new("ffmpeg-version-cancel-isolation");
    let fake = FakeProcess::new("success");
    let path = version_tool(&fake, &root, ffmpeg_tool_name(), "success");
    let processes = ProcessState::default();
    *processes.current_job_id.lock().unwrap() = Some("cancelled-job".into());
    *processes.cancel_requested.lock().unwrap() = Some("cancelled-job".into());
    assert!(!ffmpeg_tool_is_usable(&path, Some(&processes), &processes));
    assert!(!path.with_extension("probe-ran").exists());
    assert!(!processes.shutting_down.load(Ordering::SeqCst));
    // Utility requests belong to the app, not the cancelled download job.
    assert!(ffmpeg_tool_is_usable(&path, None, &processes));
    *processes.current_job_id.lock().unwrap() = Some("next-job".into());
    assert!(ffmpeg_tool_is_usable(&path, Some(&processes), &processes));
    assert!(processes.current_child.lock().unwrap().is_none());
    assert!(processes.utility_children.lock().unwrap().is_empty());
}

#[test]
fn integration_ffmpeg_version_probes_cannot_succeed_after_shutdown_was_requested() {
    use std::sync::atomic::Ordering;
    let root = TempRoot::new("ffmpeg-version-stopped");
    let fake = FakeProcess::new("success");
    let path = version_tool(&fake, &root, ffmpeg_tool_name(), "success");
    let utility = ProcessState::default();
    utility.shutting_down.store(true, Ordering::SeqCst);
    assert!(!ffmpeg_tool_is_usable(&path, None, &utility));
    assert!(utility.utility_children.lock().unwrap().is_empty());
    let active = ProcessState::default();
    active.shutting_down.store(true, Ordering::SeqCst);
    let utility = ProcessState::default();
    assert!(!ffmpeg_tool_is_usable(&path, Some(&active), &utility));
    assert!(active.current_child.lock().unwrap().is_none());
    assert!(utility.utility_children.lock().unwrap().is_empty());
}

#[test]
fn integration_missing_runtime_and_stale_setting_fail_without_using_ambient_tools() {
    let root = TempRoot::new("runtime-lookup");
    let search = root.path("isolated search path");
    std::fs::create_dir(&search).unwrap();
    let configured = root.path("configured yt-dlp");
    let configured = configured.to_str().unwrap();
    assert!(resolve_yt_dlp_in_paths(None, None)
        .unwrap_err()
        .contains("yt-dlp"));
    assert!(resolve_yt_dlp_in_paths(Some(configured), Some(search.as_os_str())).is_err());
    let discovered = search.join(format!("yt-dlp{}", std::env::consts::EXE_SUFFIX));
    std::fs::write(&discovered, b"lookup fixture, not executed").unwrap();
    assert_eq!(
        resolve_yt_dlp_in_paths(Some(configured), Some(search.as_os_str())).unwrap(),
        discovered.to_str().unwrap()
    );
    std::fs::write(configured, b"explicit runtime path").unwrap();
    assert_eq!(
        resolve_yt_dlp_in_paths(Some(configured), Some(search.as_os_str())).unwrap(),
        configured
    );
}

#[test]
fn missing_ffmpeg_rejects_each_operation_that_requires_postprocessing() {
    for preset in ["audio_mp3", "audio_opus", "text", "text_timestamps"] {
        let job = prepare_download_job(
            request_from_preset(
                download_preset_for_key(Some(preset)),
                "https://example.com/clip".into(),
                false,
            ),
            DownloadOptions::from(&AppConfig::default()),
            "/synthetic".into(),
            preset.into(),
        );
        let error = build_download_args(&job, "clip.%(ext)s".into(), None, None).unwrap_err();
        assert!(error.contains("ffmpeg") && error.contains("ffprobe"));
    }
    let mut request = request_from_preset(
        download_preset_for_key(None),
        "https://example.com/clip".into(),
        false,
    );
    for cut in [false, true] {
        request.format = if cut { "best" } else { "bestvideo+bestaudio" }.into();
        request.cut_at_timestamp_enabled = cut;
        request.cut_start_time = cut.then_some(42.0);
        let job = prepare_download_job(
            request.clone(),
            DownloadOptions::from(&AppConfig::default()),
            "/synthetic".into(),
            "job".into(),
        );
        assert!(build_download_args(&job, "clip".into(), None, None).is_err());
    }
}

#[test]
fn missing_output_setting_and_empty_explicit_directory_are_controlled_errors() {
    let state = crate::state::AppState::new(
        AppConfig::default(),
        rusqlite::Connection::open_in_memory().unwrap(),
    );
    assert!(resolve_output_dir(&state.config, None).is_err());
    assert!(resolve_output_dir(&state.config, Some(" ".into())).is_err());
    assert_eq!(
        resolve_output_dir(&state.config, Some("/synthetic/Grüße 🌲".into())).unwrap(),
        "/synthetic/Grüße 🌲"
    );
}
